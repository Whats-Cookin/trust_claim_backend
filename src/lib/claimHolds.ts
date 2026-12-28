import { prisma } from './prisma';

/** Ids of claims held out of public listings (see claim_holds). */
export async function heldClaimIds(): Promise<number[]> {
  const rows = await prisma.$queryRaw<{ claim_id: number }[]>`SELECT claim_id FROM claim_holds`;
  return rows.map((r) => r.claim_id);
}

/**
 * Edges the public graph shows: not a held claim's, except when that claim itself is being looked at.
 * The graph pipeline also runs on a timer that knows nothing of holds, so their edges can exist.
 */
export async function shownEdges(lookingAt?: number): Promise<{ claimId: { notIn: number[] } }> {
  return { claimId: { notIn: (await heldClaimIds()).filter((id) => id !== lookingAt) } };
}
