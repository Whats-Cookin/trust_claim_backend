// The DID a person issues claims as, and the key that signs for it.
//
//  - Bluesky sign-in proves a did:plc; a wallet signature proves a did:ethr.
//    Those DIDs are the person's own: we hold no key for them.
//  - Anyone else gets a custodial did:web:<host>:u:<id>. We keep its ed25519 key,
//    encrypted under LT_CUSTODY_KEY, and serve its DID document at
//    /u/<id>/did.json. The document says it is custodial (`controller` is the
//    LinkedTrust server DID), so nobody mistakes our signature for theirs.
//
// A user's older claims carry earlier issuer strings (".../user/N", "user:N");
// userIssuerAliases lists them all so ownership checks still recognise them.

import crypto from 'crypto';
import { prisma } from './prisma';
import { requireSecret } from './secrets';

const host = () => new URL(process.env.BASE_URL || 'https://live.linkedtrust.us').host;
export const serverDid = () => `did:web:${host()}`;
export const custodialDidFor = (userId: number) => `did:web:${host()}:u:${userId}`;

// ── base58btc multibase for an ed25519 Multikey ──────────────────────────────
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
export function base58(bytes: Uint8Array): string {
  let n = BigInt('0x' + (Buffer.from(bytes).toString('hex') || '0'));
  let out = '';
  while (n > 0n) { out = B58[Number(n % 58n)] + out; n /= 58n; }
  for (const b of bytes) { if (b === 0) out = '1' + out; else break; }
  return out;
}
function ed25519Multibase(publicKey: crypto.KeyObject): string {
  const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  return 'z' + base58(Buffer.concat([Buffer.from([0xed, 0x01]), raw]));
}

// ── custody encryption ───────────────────────────────────────────────────────
function custodyKey(): Buffer {
  return crypto.createHash('sha256').update(requireSecret('LT_CUSTODY_KEY')).digest();
}
function seal(plain: string): string {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', custodyKey(), iv);
  const body = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return ['v1', iv.toString('base64'), c.getAuthTag().toString('base64'), body.toString('base64')].join('.');
}
function unseal(sealed: string): string {
  const [v, iv, tag, body] = sealed.split('.');
  if (v !== 'v1') throw new Error('unknown custody format');
  const d = crypto.createDecipheriv('aes-256-gcm', custodyKey(), Buffer.from(iv, 'base64'));
  d.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([d.update(Buffer.from(body, 'base64')), d.final()]).toString('utf8');
}

/** Record a DID the person proved at sign-in (Bluesky did:plc, wallet did:ethr). */
export async function recordProvenDid(userId: number, did: string, kind: 'bluesky' | 'ethereum'): Promise<void> {
  const existing = await prisma.userDid.findUnique({ where: { userId } });
  if (existing) return; // a person keeps the DID they first issued under
  const owner = await prisma.userDid.findUnique({ where: { did } });
  if (owner) return;
  await prisma.userDid.create({ data: { userId, did, kind } }).catch(() => undefined);
}

/** The DID `userId` issues claims as; creates a custodial did:web on first use. */
export async function userIssuerDid(userId: number): Promise<string> {
  const existing = await prisma.userDid.findUnique({ where: { userId } });
  if (existing) return existing.did;

  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const did = custodialDidFor(userId);
  try {
    await prisma.userDid.create({
      data: {
        userId,
        did,
        kind: 'custodial',
        publicKeyMultibase: ed25519Multibase(publicKey),
        encryptedPrivateKey: seal(privateKey.export({ format: 'pem', type: 'pkcs8' }).toString()),
      },
    });
    return did;
  } catch {
    // Another request created it first.
    const row = await prisma.userDid.findUnique({ where: { userId } });
    if (row) return row.did;
    throw new Error(`could not create DID for user ${userId}`);
  }
}

/** The custodial signing key for `userId`, or null when the DID is their own. */
export async function custodialSigner(userId: number): Promise<{ did: string; keyId: string; privateKey: crypto.KeyObject } | null> {
  const row = await prisma.userDid.findUnique({ where: { userId } });
  if (!row || row.kind !== 'custodial' || !row.encryptedPrivateKey) return null;
  return { did: row.did, keyId: `${row.did}#key-1`, privateKey: crypto.createPrivateKey(unseal(row.encryptedPrivateKey)) };
}

/** Public key for a custodial verification method (did:web:<host>:u:<id>#key-1). */
export async function custodialPublicKey(verificationMethod: string): Promise<crypto.KeyObject | null> {
  const did = verificationMethod.split('#')[0];
  const row = await prisma.userDid.findUnique({ where: { did } });
  if (!row || row.kind !== 'custodial' || !row.encryptedPrivateKey) return null;
  return crypto.createPublicKey(crypto.createPrivateKey(unseal(row.encryptedPrivateKey)));
}

/** Every issuer string this user's claims may carry, newest form first. */
export async function userIssuerAliases(userId: number): Promise<string[]> {
  const [row, user] = await Promise.all([
    prisma.userDid.findUnique({ where: { userId } }),
    prisma.user.findUnique({ where: { id: userId }, select: { authProviderId: true } }),
  ]);
  const base = (process.env.BASE_URL || 'https://live.linkedtrust.us').replace(/\/+$/, '');
  const out = [
    row?.did,
    `${base}/user/${userId}`,
    `${base}/users/${userId}`,
    `user:${userId}`,
    String(userId),
    user?.authProviderId?.startsWith('did:') ? user.authProviderId : undefined,
  ].filter((v): v is string => Boolean(v));
  return Array.from(new Set(out));
}

/** The DID document for a custodial did:web user, or null. */
export async function custodialDidDocument(userId: number): Promise<Record<string, unknown> | null> {
  const row = await prisma.userDid.findUnique({ where: { userId } });
  if (!row || row.kind !== 'custodial' || !row.publicKeyMultibase) return null;
  const base = (process.env.BASE_URL || 'https://live.linkedtrust.us').replace(/\/+$/, '');
  const keyId = `${row.did}#key-1`;
  return {
    '@context': ['https://www.w3.org/ns/did/v1', 'https://w3id.org/security/multikey/v1'],
    id: row.did,
    controller: serverDid(),
    alsoKnownAs: [`${base}/user/${userId}`],
    verificationMethod: [{ id: keyId, type: 'Multikey', controller: row.did, publicKeyMultibase: row.publicKeyMultibase }],
    assertionMethod: [keyId],
  };
}
