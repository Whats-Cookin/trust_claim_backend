import { Request, Response } from 'express';
import { inside, prisma } from '../lib/prisma';
import { AuthRequest } from '../lib/auth';
import { userIdToUri } from '../lib/validators';
import { userIssuerAliases } from '../lib/userIdentity';
import { publicErrorDetail } from '../lib/publicError';

/**
 * Relationship types that indicate identity equivalence.
 * These are used for transitive identity linking (e.g., "this GitHub is the same person as this DID").
 *
 * Supports both:
 * - Legacy: claim="SAME_AS"
 * - New: claim="RELATED_TO" with aspect="relationship:same-as"
 *
 * Future relationship types (e.g., "worked-for", "subsidiary-of") would use different aspects
 * and would NOT be included here since they don't imply identity equivalence.
 */
export const IDENTITY_EQUIVALENT_ASPECTS = ['relationship:same-as'] as const;

/**
 * Builds a Prisma where clause to find identity-equivalent claims.
 * This is the single source of truth for what constitutes an identity link.
 *
 * @param uriField - Which field to match the URI against ('subject' or 'object')
 * @param uri - The URI to search for
 * @returns Prisma where clause
 */
export function buildIdentityLinkWhereClause(uriField: 'subject' | 'object', uri: string) {
  const baseCondition = uriField === 'subject'
    ? { subject: uri, object: { not: null } }
    : { object: uri };

  return {
    ...baseCondition,
    OR: [
      // Legacy: direct SAME_AS claim type
      { claim: "SAME_AS" },
      // New: RELATED_TO with identity-equivalent aspect
      {
        claim: "RELATED_TO",
        aspect: { in: [...IDENTITY_EQUIVALENT_ASPECTS] }
      }
    ]
  };
}

// Every way a LinkedTrust account has been written as an issuer over the years.
function issuerForms(issuerId: string): string[] {
  const m = /^(?:user:|https?:\/\/[^/]+\/users?\/)(\d+)$/.exec(issuerId);
  if (!m) return [issuerId];
  const id = m[1];
  return [`user:${id}`, ...['https://live.linkedtrust.us', 'https://linkedtrust.us', 'http://trustclaims.whatscookin.us']
    .flatMap((base) => [`${base}/user/${id}`, `${base}/users/${id}`])];
}

/**
 * Which identity links count.
 *  - 'attested': the issuer is one side of the link (you can say "this is also me",
 *    not "these two strangers are the same"), or the server verified a sign-in.
 *  - 'verified': only links the server wrote after a sign-in proved the account
 *    (howKnown VERIFIED_LOGIN; the public claim API cannot set it).
 */
export type LinkStrength = 'attested' | 'verified';

function linkCounts(c: { subject: string; object: string | null; issuerId: string | null; howKnown: string | null }, strength: LinkStrength): boolean {
  if (!c.issuerId) return false;
  if (c.howKnown === 'VERIFIED_LOGIN') return true;
  if (strength === 'verified') return false;
  const forms = issuerForms(c.issuerId);
  return forms.includes(c.subject) || (!!c.object && forms.includes(c.object));
}

const MAX_LINK_DEPTH = 3;
const MAX_LINKED = 50;

/**
 * All URIs linked to `uri` by identity-equivalent claims (SAME_AS, or RELATED_TO
 * with aspect relationship:same-as), both directions, bounded in depth and size.
 */
export async function findLinkedSubjects(uri: string, strength: LinkStrength = 'attested', db = prisma): Promise<Set<string>> {
  const linkedSubjects = new Set<string>([uri]);
  const visited = new Set<string>();
  let frontier = [uri];
  const select = { subject: true, object: true, issuerId: true, howKnown: true } as const;

  for (let depth = 0; depth < MAX_LINK_DEPTH && frontier.length && linkedSubjects.size < MAX_LINKED; depth++) {
    const next: string[] = [];
    for (const currentUri of frontier) {
      if (visited.has(currentUri)) continue;
      visited.add(currentUri);

      const [subjectClaims, objectClaims] = await Promise.all([
        db.claim.findMany({ where: buildIdentityLinkWhereClause('subject', currentUri), select, take: MAX_LINKED }),
        db.claim.findMany({ where: buildIdentityLinkWhereClause('object', currentUri), select, take: MAX_LINKED }),
      ]);

      for (const c of subjectClaims) {
        if (c.object && linkCounts(c, strength) && !linkedSubjects.has(c.object)) {
          linkedSubjects.add(c.object);
          next.push(c.object);
        }
      }
      for (const c of objectClaims) {
        if (linkCounts(c, strength) && !linkedSubjects.has(c.subject)) {
          linkedSubjects.add(c.subject);
          next.push(c.subject);
        }
      }
      if (linkedSubjects.size >= MAX_LINKED) break;
    }
    frontier = next;
  }

  return linkedSubjects;
}

/**
 * GET /api/identity/subjects?uri=X
 * Returns all subjects linked to the given URI via SAME_AS claims
 */
export async function getLinkedSubjects(req: Request, res: Response): Promise<Response> {
  console.log('=== GET /api/identity/subjects - Request received ===');
  console.log('Query params:', JSON.stringify(req.query, null, 2));
  console.log('=====================================================');

  try {
    const { uri } = req.query;

    if (!uri || typeof uri !== 'string') {
      console.error('Missing or invalid URI parameter');
      return res.status(400).json({
        success: false,
        error: 'Missing URI parameter',
        details: 'URI query parameter is required and must be a string'
      });
    }

    console.log('Finding linked subjects for URI:', uri);
    const linkedSubjects = await findLinkedSubjects(uri);
    const subjectsArray = Array.from(linkedSubjects);

    console.log(`Found ${subjectsArray.length} linked subjects (including original)`);

    return res.status(200).json({
      success: true,
      uri,
      subjects: subjectsArray,
      count: subjectsArray.length
    });
  } catch (error) {
    console.error('=== Error finding linked subjects ===');
    console.error('Error details:', error);
    console.error('=====================================');

    return res.status(500).json({
      success: false,
      error: 'Failed to find linked subjects',
      details: publicErrorDetail(error),
      timestamp: new Date().toISOString()
    });
  }
}

/**
 * GET /api/identity/linked?uri1=X&uri2=Y
 * Checks if two URIs are connected via SAME_AS claims (transitive closure)
 */
export async function checkLinkedIdentities(req: Request, res: Response): Promise<Response> {
  console.log('=== GET /api/identity/linked - Request received ===');
  console.log('Query params:', JSON.stringify(req.query, null, 2));
  console.log('====================================================');

  try {
    const { uri1, uri2 } = req.query;

    if (!uri1 || typeof uri1 !== 'string' || !uri2 || typeof uri2 !== 'string') {
      console.error('Missing or invalid URI parameters');
      return res.status(400).json({
        success: false,
        error: 'Missing URI parameters',
        details: 'Both uri1 and uri2 query parameters are required and must be strings'
      });
    }

    console.log('Checking if URIs are linked:', { uri1, uri2 });

    // Find all subjects linked to uri1
    const linkedSubjects = await findLinkedSubjects(uri1);
    const linked = linkedSubjects.has(uri2);

    console.log(`URIs are ${linked ? 'LINKED' : 'NOT LINKED'}`);
    console.log(`Total subjects in linkage set: ${linkedSubjects.size}`);

    return res.status(200).json({
      success: true,
      linked,
      uri1,
      uri2,
      subjects: Array.from(linkedSubjects),
      message: linked
        ? `${uri1} and ${uri2} are connected via SAME_AS claims`
        : `${uri1} and ${uri2} are not connected`
    });
  } catch (error) {
    console.error('=== Error checking linked identities ===');
    console.error('Error details:', error);
    console.error('========================================');

    return res.status(500).json({
      success: false,
      error: 'Failed to check linked identities',
      details: publicErrorDetail(error),
      timestamp: new Date().toISOString()
    });
  }
}

/**
 * GET /api/identity/is-me?subjectUri=X
 * Checks if the given subjectUri is linked to the logged-in user
 * Requires authentication
 */
export async function checkIsMe(req: AuthRequest, res: Response): Promise<Response> {
  console.log('=== GET /api/identity/is-me - Request received ===');
  console.log('Query params:', JSON.stringify(req.query, null, 2));
  console.log('User:', JSON.stringify(req.user, null, 2));
  console.log('==================================================');

  try {
    const { subjectUri } = req.query;

    if (!subjectUri || typeof subjectUri !== 'string') {
      console.error('Missing or invalid subjectUri parameter');
      return res.status(400).json({
        success: false,
        error: 'Missing subjectUri parameter',
        details: 'subjectUri query parameter is required and must be a string'
      });
    }

    if (!req.user?.id) {
      console.error('No authenticated user found');
      return res.status(401).json({
        success: false,
        error: 'Authentication required',
        details: 'This endpoint requires authentication'
      });
    }

    const userId = req.user.id;
    const userDid = req.user.did;  // DID for wallet-authenticated users
    console.log('Checking if subjectUri is linked to user:', { userId, userDid, subjectUri });

    // Convert user ID to URI format
    const userUri = userIdToUri(userId);
    if (!userUri) {
      console.error('Could not convert userId to URI:', userId);
      return res.status(500).json({
        success: false,
        error: 'Invalid user ID format',
        details: 'Could not convert user ID to URI format'
      });
    }

    console.log('User URI:', userUri);
    console.log('User DID:', userDid || 'none');

    // Find all subjects linked to the user's URI
    // Ownership needs proof: only links a verified sign-in produced count here.
    const userSubjects = await findLinkedSubjects(userUri, 'verified', inside);

    // Also every other issuer form of this account (its DID, older URIs).
    const identities = new Set<string>(await userIssuerAliases(Number(userId)));
    if (userDid) identities.add(userDid);
    identities.delete(userUri);
    for (const id of identities) {
      const linked = await findLinkedSubjects(id, 'verified', inside);
      linked.forEach(s => userSubjects.add(s));
    }

    const isMe = userSubjects.has(subjectUri);

    console.log(`subjectUri ${isMe ? 'IS' : 'IS NOT'} linked to user`);
    console.log(`User has ${userSubjects.size} linked subjects`);

    return res.status(200).json({
      success: true,
      isMe,
      subjectUri,
      userUri,
      userSubjects: Array.from(userSubjects),
      message: isMe
        ? `${subjectUri} is linked to your account`
        : `${subjectUri} is not linked to your account`
    });
  } catch (error) {
    console.error('=== Error checking is-me ===');
    console.error('Error details:', error);
    console.error('============================');

    return res.status(500).json({
      success: false,
      error: 'Failed to check identity ownership',
      details: publicErrorDetail(error),
      timestamp: new Date().toISOString()
    });
  }
}
