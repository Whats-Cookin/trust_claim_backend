import { PrismaClient } from '@prisma/client';
import { shown, withheldNodes } from './shown';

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

/** Numbers of the private claims that name one of these nodes, and nothing else about them. A first sieve: the caller compares the addresses. */
export async function privateClaimsAbout(nodeUris: string[]): Promise<number[]> {
  const uris = nodeUris.map((uri) => uri.toLowerCase());
  const rows = await everything.$queryRaw<{ id: number }[]>`
    SELECT id FROM "Claim", LATERAL (VALUES (lower(split_part(subject, '#', 1))), (lower(split_part(object, '#', 1)))) AS e(uri)
    WHERE exposure <> 'PUBLIC' AND (e.uri = ANY(${uris}) OR 'https://' || e.uri = ANY(${uris}))
    GROUP BY id ORDER BY id`;
  return rows.map((r) => r.id);
}

/** Numbers of the private claims these addresses signed. */
export async function privateClaimsBy(issuers: string[]): Promise<number[]> {
  const rows = await everything.claim.findMany({ where: { exposure: { not: 'PUBLIC' }, issuerId: { in: issuers } }, select: { id: true } });
  return rows.map((r) => r.id);
}
