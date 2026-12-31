// Whoever made a claim signs it afterwards. Claims from before every one was signed name their
// issuer and have no proof. Signing changes nothing that the claim says: its number, words, source,
// date and place in the graph stay. Only a session of the account that made it can do this.

import type { Response } from 'express';
import type { Claim } from '@prisma/client';
import { AuthRequest } from '../lib/auth';
import { signWitnessedClaim, WitnessVia } from '../lib/claimSigning';
import { verifyClaimSignature } from '../lib/crypto';
import { prisma } from '../lib/prisma';
import { userIssuerAliases, userIssuerDid } from '../lib/userIdentity';

/** The sign-ins a signature can name, as a person would. */
const ACCOUNT: Partial<Record<WitnessVia, string>> = {
  'google-oauth': 'Google',
  'bluesky-oauth': 'Bluesky',
  'github-oauth': 'GitHub',
  'linkedin-oauth': 'LinkedIn',
  'ethereum-signature': 'wallet',
  password: 'LinkedTrust',
};

/** The unsigned claim at this address, when the signed-in account made it. */
async function ownUnsigned(req: AuthRequest): Promise<{ claim: Claim; userId: number; via: WitnessVia; account: string } | null> {
  const id = /^\d{1,9}$/.test(req.params.id) ? Number(req.params.id) : 0;
  const userId = Number(req.user?.id);
  const via = req.user?.via as WitnessVia;
  const account = ACCOUNT[via];
  if (!id || !userId || !account) return null;
  const claim = await prisma.claim.findUnique({ where: { id } });
  if (!claim || claim.proof || !claim.issuerId) return null;
  return (await userIssuerAliases(userId)).includes(claim.issuerId) ? { claim, userId, via, account } : null;
}

// GET /api/claims/:id/sign : the account it would be signed with, or null when it is not theirs to sign.
export async function canSignOwn(req: AuthRequest, res: Response): Promise<any> {
  return res.set('Cache-Control', 'no-store').json({ account: (await ownUnsigned(req))?.account ?? null });
}

// POST /api/claims/:id/sign
export async function signOwn(req: AuthRequest, res: Response): Promise<any> {
  const own = await ownUnsigned(req);
  if (!own) return res.status(403).json({ error: 'Only the account that made this can sign it, once' });
  const { claim, userId, via } = own;
  const issuerId = await userIssuerDid(userId);
  const proof = await signWitnessedClaim({ ...claim, issuerId }, { actor: issuerId, via }, userId);
  if (!(await verifyClaimSignature(claim, proof))) return res.status(500).json({ error: 'Could not sign this. Nothing was changed.' });
  try {
    // Only if it is still as it was read.
    const { count } = await prisma.claim.updateMany({
      where: { id: claim.id, proof: null, issuerId: claim.issuerId, statement: claim.statement, lastUpdatedAt: claim.lastUpdatedAt },
      data: { proof, issuerId, issuerIdType: 'DID', lastUpdatedAt: new Date() },
    });
    return count ? res.json({ success: true, claim: { id: claim.id } }) : res.status(409).json({ error: 'This has changed. Load the page again.' });
  } catch (error: any) {
    if (error?.code === 'P2002') return res.status(409).json({ error: 'You have already signed another record with the same words' });
    throw error;
  }
}
