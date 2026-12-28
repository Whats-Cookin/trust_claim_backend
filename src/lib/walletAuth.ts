import crypto from 'crypto';
import { secp256k1 } from '@noble/curves/secp256k1';
import { keccak_256 } from '@noble/hashes/sha3';

// Wallet sign-in proves control of an Ethereum address: the server issues a
// one-time message, the wallet signs it (personal_sign / EIP-191), and the
// signature must recover to the address. Without that, anyone could name any
// address and receive its session.

const CHALLENGE_TTL_MS = 5 * 60 * 1000;
const challenges = new Map<string, { message: string; expiresAt: number }>();

function sweep(now: number) {
  for (const [k, v] of challenges) if (v.expiresAt <= now) challenges.delete(k);
}

export function normalizeAddress(address: unknown): string | null {
  if (typeof address !== 'string') return null;
  const a = address.trim().toLowerCase();
  return /^0x[0-9a-f]{40}$/.test(a) ? a : null;
}

export function issueWalletChallenge(address: string, host: string): string {
  const now = Date.now();
  sweep(now);
  const nonce = crypto.randomBytes(16).toString('hex');
  const message =
    `${host} wants you to sign in with your Ethereum account:\n${address}\n\n` +
    `Nonce: ${nonce}\nIssued At: ${new Date(now).toISOString()}`;
  challenges.set(address, { message, expiresAt: now + CHALLENGE_TTL_MS });
  return message;
}

export function recoverPersonalSign(message: string, signature: string): string | null {
  const hex = signature.startsWith('0x') ? signature.slice(2) : signature;
  if (!/^[0-9a-fA-F]{130}$/.test(hex)) return null;
  const bytes = Buffer.from(hex, 'hex');
  let v = bytes[64];
  if (v >= 27) v -= 27;
  if (v !== 0 && v !== 1) return null;
  const msg = Buffer.from(message, 'utf8');
  const digest = keccak_256(
    Buffer.concat([Buffer.from(`\x19Ethereum Signed Message:\n${msg.length}`, 'utf8'), msg])
  );
  try {
    const sig = secp256k1.Signature.fromCompact(bytes.subarray(0, 64)).addRecoveryBit(v);
    const pub = sig.recoverPublicKey(digest).toRawBytes(false);
    return '0x' + Buffer.from(keccak_256(pub.subarray(1))).subarray(-20).toString('hex');
  } catch {
    return null;
  }
}

/** True only if `signature` signs the outstanding challenge for `address`. Single use. */
export function verifyWalletChallenge(address: string, message: unknown, signature: unknown): boolean {
  const now = Date.now();
  const pending = challenges.get(address);
  if (!pending || pending.expiresAt <= now) return false;
  if (typeof message !== 'string' || typeof signature !== 'string') return false;
  if (message !== pending.message) return false;
  challenges.delete(address);
  return recoverPersonalSign(message, signature) === address;
}
