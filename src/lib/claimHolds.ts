import { prisma } from './prisma';

/** Ids of claims held out of public listings (see claim_holds). */
export async function heldClaimIds(): Promise<number[]> {
  const rows = await prisma.$queryRaw<{ claim_id: number }[]>`SELECT claim_id FROM claim_holds`;
  return rows.map((r) => r.claim_id);
}

/** SQL fragment for raw feed queries over "Claim" c. */
export const NOT_HELD_SQL = 'AND NOT EXISTS (SELECT 1 FROM claim_holds h WHERE h.claim_id = c.id)';
