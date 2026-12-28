import { Claim, Exposure, PrismaClient } from '@prisma/client';
import { saysSame, shown, withheldNodes } from './shown';

// Singleton pattern for Prisma client
const globalForPrisma = global as unknown as { prisma: PrismaClient };

// Not exported, and the only client made in this server: whatever is read goes through lib/shown.ts.
const everything = globalForPrisma.prisma || new PrismaClient({
  log: process.env.NODE_ENV === 'development' ? ['query', 'error', 'warn'] : ['error'],
});

if (process.env.NODE_ENV !== 'production') globalForPrisma.prisma = everything;

/** The database as everyone sees it. */
export const prisma = shown(everything);

/**
 * For this server's own checks, never for an answer: private claims stay out, and a claim says which
 * node it is about even when that node is private.
 */
export const inside = shown(everything, { ends: true });

/** Whether any of these is an address of a private node, however it is written. */
export async function anyWithheld(uris: string[]): Promise<boolean> {
  const withheld = await withheldNodes(everything);
  return uris.some((uri) => withheld.hides(uri));
}

/** Everyone's view, and these private claims in full. For lib/exposure.ts, which asks who is reading. */
export const opened = (claimIds: number[]): PrismaClient => shown(everything, { opened: claimIds });

/** The level of a claim that is not there for everyone, or null: it is private, or it says what else a private node is. */
export async function withheldLevel(id: number): Promise<Exposure | null> {
  const [claim] = await everything.$queryRaw<{ exposure: Exposure; claim: string }[]>`
    SELECT id, exposure::text, claim, aspect, subject, object, "sourceURI", "issuerId" FROM "Claim" WHERE id = ${id}`;
  if (!claim || claim.exposure !== 'PUBLIC') return claim?.exposure ?? null;
  return saysSame(claim) && (await withheldNodes(everything)).namingOf(claim) ? 'PRIVATE' : null;
}

/**
 * Numbers of the private claims that name one of these nodes, and nothing else about them. A first sieve: the
 * caller compares the addresses. Held ones are left out (lib/claimHolds.ts), but for the one that is looked at.
 */
export async function privateClaimsAbout(nodeUris: string[], lookingAt = 0): Promise<number[]> {
  const uris = nodeUris.map((uri) => uri.toLowerCase());
  const rows = await everything.$queryRaw<{ id: number }[]>`
    SELECT id FROM "Claim", LATERAL (VALUES (lower(split_part(subject, '#', 1))), (lower(split_part(object, '#', 1)))) AS e(uri)
    WHERE exposure <> 'PUBLIC' AND (e.uri = ANY(${uris}) OR 'https://' || e.uri = ANY(${uris}))
      AND id NOT IN (SELECT claim_id FROM claim_holds WHERE claim_id <> ${lookingAt})
    GROUP BY id ORDER BY id`;
  return rows.map((r) => r.id);
}

/** What the database holds one claim of (Claim_subject_issuerId_claim_sourceURI_statement_key). */
export type ClaimKey = Pick<Claim, 'subject' | 'issuerId' | 'claim' | 'sourceURI' | 'statement'>;
/** The private claim with this key, or null. */
export const privateClaimWith = ({ subject, issuerId, claim, sourceURI, statement }: ClaimKey) =>
  everything.claim.findFirst({
    where: { subject, issuerId, claim, sourceURI, statement, exposure: { not: 'PUBLIC' } },
    select: { id: true, issuerId: true, createdAt: true, subject: true, claim: true, exposure: true },
  });

/** Numbers of the private claims these addresses signed. */
export async function privateClaimsBy(issuers: string[]): Promise<number[]> {
  const rows = await everything.claim.findMany({ where: { exposure: { not: 'PUBLIC' }, issuerId: { in: issuers } }, select: { id: true } });
  return rows.map((r) => r.id);
}
