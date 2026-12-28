// Which email addresses are proven, and by what.
//
// An address is proven when a sign-in provider says it verified it (Google and
// LinkedIn `email_verified`, GitHub `verified`, Bluesky `emailConfirmed`). Apps
// behind "Sign in with LinkedTrust" match accounts by email, so OIDC reports
// `email_verified: true` only for an address recorded here.

import { prisma } from './prisma';
import { normalizeEmail } from './userEmail';
import type { User } from '@prisma/client';

export type EmailProofMethod = 'google' | 'github' | 'linkedin' | 'bluesky' | 'backfill-provider';

/** Record that `userId` proved `email`. Never moves an address another user already proved. */
export async function recordVerifiedEmail(userId: number, email: string | null | undefined, method: EmailProofMethod): Promise<void> {
  if (!email) return;
  const normalized = normalizeEmail(email);
  if (!normalized || /@(atproto|linkedin)\.local$/.test(normalized)) return;
  const existing = await prisma.userEmailProof.findUnique({ where: { email: normalized } });
  if (existing) return;
  await prisma.userEmailProof.create({ data: { userId, email: normalized, method } }).catch(() => undefined);
}

export async function isEmailVerified(userId: number, email: string | null | undefined): Promise<boolean> {
  if (!email) return false;
  const proof = await prisma.userEmailProof.findUnique({ where: { email: normalizeEmail(email) } });
  return proof?.userId === userId;
}

/**
 * A provider just proved `email`, and it belongs to `user` on record. If nobody had
 * proven it before, whoever registered it may not own it: a password set by that
 * registration is removed, so only the proven owner can get in from now on.
 */
export async function takeOwnershipByVerifiedEmail(user: User, email: string, method: EmailProofMethod): Promise<void> {
  const provenBefore = await isEmailVerified(user.id, email);
  if (!provenBefore && user.passwordHash) {
    await prisma.user.update({ where: { id: user.id }, data: { passwordHash: null } });
    console.log(`[auth] user ${user.id}: unproven password removed after ${method} proved ${email}`);
  }
  await recordVerifiedEmail(user.id, email, method);
}
