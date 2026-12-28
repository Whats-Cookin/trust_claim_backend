import { reconstructSignedMessage } from './sign-linked-claim';
import { recoverPersonalSign } from './walletAuth';

// A proof sent with a claim names its own signer. It is kept only if the
// signature checks out over this exact claim; then the signer is the issuer.
export function verifiedClientSigner(claim: Record<string, any>, proof: unknown): string | null {
  let p: any = proof;
  if (typeof p === 'string') {
    try { p = JSON.parse(p); } catch { return null; }
  }
  if (!p || typeof p !== 'object') return null;
  if (p.type !== 'EthereumEip712Signature2021') return null;
  const address = typeof p.ethereumAddress === 'string' ? p.ethereumAddress.toLowerCase() : '';
  if (!/^0x[0-9a-f]{40}$/.test(address) || typeof p.proofValue !== 'string') return null;
  const cleaned = Object.fromEntries(Object.entries(claim).filter(([, v]) => v !== null && v !== undefined));
  let message: string;
  try { message = reconstructSignedMessage(cleaned, p); } catch { return null; }
  return recoverPersonalSign(message, p.proofValue) === address ? `did:ethr:${address}` : null;
}
