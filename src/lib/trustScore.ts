// How much the network can trust a person, from evidence it can check.
//
// Every point comes from something proven: a provider-verified email, a DID the
// person signed in with, a domain they control, trust-root status, or an
// endorsement from someone who is trusted in their own right. Self-asserted
// links and anonymous claims add nothing.
//
// Below WRITE_THRESHOLD a person can still sign in and do what builds trust
// (link accounts, prove a domain, collect endorsements), but cannot post
// arbitrary claims.

import { isBlocked } from './blockedUsers';
// Private claims count for nothing here, and a person whose node is private keeps their score.
import { anyWithheld, inside as prisma } from './prisma';
import { resolveTrustSignal } from './oidc';
import { GREY_NAME } from './shown';
import { userIssuerAliases } from './userIdentity';
import { findLinkedSubjects } from '../api/identity';

export const WRITE_THRESHOLD = Number(process.env.LT_TRUST_WRITE_MIN || 20);

/**
 * The score this account needs to post. Accounts made from id LT_TRUST_NEW_FROM on need more than a
 * verified email, which anyone can have in a minute. Read at use: dotenv loads after imports.
 */
export function writeThreshold(userId: number): number {
  const newFrom = Number(process.env.LT_TRUST_NEW_FROM || Infinity);
  return userId >= newFrom ? Number(process.env.LT_TRUST_WRITE_MIN_NEW || 25) : WRITE_THRESHOLD;
}

export interface TrustEvidence {
  kind: 'trust-root' | 'verified-email' | 'bluesky' | 'wallet' | 'github' | 'domain' | 'endorsement';
  points: number;
  detail: string;
}

export interface TrustScore {
  userId: number;
  score: number;
  threshold: number;
  canWrite: boolean;
  evidence: TrustEvidence[];
  /** Ways to raise the score that this person has not used yet. */
  next: string[];
}

const ENDORSEMENT_CLAIMS = ['ENDORSES', 'is_vouched_for', 'VALIDATES', 'rated'];
const ENDORSEMENT_POINTS = 10;
const ENDORSEMENT_CAP = 40;
const DOMAIN_POINTS = 30;
const DOMAIN_CAP = 60;

/** Evidence that does not depend on anyone else's score. */
async function baseEvidence(userId: number): Promise<TrustEvidence[]> {
  if (isBlocked(userId)) return [];
  const [user, proofs, did, domains, signal] = await Promise.all([
    prisma.user.findUnique({ where: { id: userId }, select: { authType: true } }),
    prisma.userEmailProof.findMany({ where: { userId } }),
    prisma.userDid.findUnique({ where: { userId } }),
    prisma.$queryRaw<{ domain: string; method: string }[]>`
      SELECT domain, method FROM user_domain_proofs WHERE user_id = ${userId} AND verified_at IS NOT NULL
    `,
    resolveTrustSignal(userId).catch(() => null),
  ]);
  if (!user) return [];
  const out: TrustEvidence[] = [];
  if ((signal as any)?.isRoot) {
    out.push({ kind: 'trust-root', points: 100, detail: `trust root for ${((signal as any).roots || []).join(', ')}` });
  }
  if (proofs.length) {
    out.push({ kind: 'verified-email', points: 20, detail: `email verified by ${proofs[0].method}` });
  }
  if (did?.kind === 'bluesky') out.push({ kind: 'bluesky', points: 20, detail: did.did });
  if (did?.kind === 'ethereum') out.push({ kind: 'wallet', points: 10, detail: did.did });
  if (user.authType === 'GITHUB') out.push({ kind: 'github', points: 15, detail: 'signed in with GitHub' });
  let domainPoints = 0;
  for (const d of domains) {
    const pts = Math.min(DOMAIN_POINTS, DOMAIN_CAP - domainPoints);
    if (pts <= 0) break;
    domainPoints += pts;
    out.push({ kind: 'domain', points: pts, detail: `controls ${d.domain} (${d.method})` });
  }
  return out;
}

const sum = (e: TrustEvidence[]) => e.reduce((n, x) => n + x.points, 0);

/** The account behind an issuer string, if it is one of ours. */
export async function userIdFromIssuer(issuerId: string | null): Promise<number | null> {
  if (!issuerId) return null;
  const m = /(?::u:|^user:|\/users?\/)(\d+)$/.exec(issuerId);
  if (m) return Number(m[1]);
  if (issuerId.startsWith('did:')) {
    const row = await prisma.userDid.findUnique({ where: { did: issuerId } });
    if (row) return row.userId;
    const user = await prisma.user.findFirst({ where: { authProviderId: issuerId }, select: { id: true } });
    return user?.id ?? null;
  }
  return null;
}

const cache = new Map<number, { at: number; value: TrustScore }>();
const CACHE_MS = 5 * 60 * 1000;

export function forgetTrustScore(userId: number): void {
  cache.delete(userId);
}

export async function trustScore(userId: number): Promise<TrustScore> {
  const hit = cache.get(userId);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;

  const evidence = await baseEvidence(userId);

  // Endorsements count only on identities proven to be this person, and only
  // from endorsers whose own evidence clears the threshold.
  const aliases = await userIssuerAliases(userId);
  const subjects = new Set<string>(aliases);
  for (const a of aliases) (await findLinkedSubjects(a, 'verified', prisma)).forEach((s) => subjects.add(s));
  const received = await prisma.claim.findMany({
    where: { subject: { in: Array.from(subjects) }, claim: { in: ENDORSEMENT_CLAIMS }, issuerId: { not: null } },
    select: { issuerId: true, claim: true, stars: true },
    orderBy: { id: 'desc' },
    take: 200,
  });
  const counted = new Set<number>();
  let endorsementPoints = 0;
  for (const c of received) {
    if (endorsementPoints >= ENDORSEMENT_CAP) break;
    if (c.claim === 'rated' && !(c.stars && c.stars >= 4)) continue;
    const endorser = await userIdFromIssuer(c.issuerId);
    if (!endorser || endorser === userId || counted.has(endorser)) continue;
    counted.add(endorser);
    if (sum(await baseEvidence(endorser)) < writeThreshold(endorser)) continue;
    endorsementPoints += ENDORSEMENT_POINTS;
    // The person endorsed reads this, and an endorser whose node is private is private to them too.
    const by = (await anyWithheld([c.issuerId!])) ? GREY_NAME : c.issuerId;
    evidence.push({ kind: 'endorsement', points: ENDORSEMENT_POINTS, detail: `endorsed by ${by}` });
  }

  const score = Math.min(100, sum(evidence));
  const kinds = new Set(evidence.map((e) => e.kind));
  const next: string[] = [];
  if (!kinds.has('verified-email')) next.push('Sign in with Google, GitHub or LinkedIn');
  if (!kinds.has('bluesky')) next.push('Sign in with Bluesky');
  if (!kinds.has('domain')) next.push('Prove you control a domain');
  if (!kinds.has('endorsement')) next.push('Get endorsed by someone already trusted here');

  const threshold = writeThreshold(userId);
  const value: TrustScore = { userId, score, threshold, canWrite: score >= threshold, evidence, next };
  cache.set(userId, { at: Date.now(), value });
  return value;
}

/**
 * Claims anyone signed in may post, whatever their score: statements that link
 * accounts to themselves. These are how a new person builds evidence.
 */
export function isCredibilityClaim(claim: string, subject: string, object: string | null | undefined, aliases: string[]): boolean {
  const own = (u: string | null | undefined) => !!u && aliases.includes(u);
  if (!['SAME_AS', 'HAS_ACCOUNT', 'RELATED_TO'].includes(claim)) return false;
  return own(subject) || own(object);
}

/** Route guard: the signed-in person must be trusted enough to post content. */
export function requireWriteTrust(req: any, res: any, next: any) {
  const id = Number(req.user?.id);
  if (!id) return res.status(401).json({ error: 'Not signed in' });
  trustScore(id)
    .then((t) => {
      if (t.canWrite) return next();
      return res.status(403).json({
        success: false,
        code: 'TRUST_TOO_LOW',
        error: 'Your account does not have enough trust to post this yet.',
        message: 'Your account does not have enough trust to post this yet.',
        score: t.score,
        threshold: t.threshold,
        next: t.next,
      });
    })
    .catch(next);
}
