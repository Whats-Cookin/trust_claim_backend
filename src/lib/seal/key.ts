// LinkedTrust's seal key and certificate (docs/document-signing.md, "The certificate").
// LT_SEAL_KEY: PEM, PKCS#8. LT_SEAL_CERT: PEM, the seal certificate first, then the root.
// The key stays in this process; the process that reads a PDF asks it to sign.

import crypto from 'crypto';
import type { SealBy } from './seal';

const pems = (text: string) => text.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? [];
const env = (name: string) => (process.env[name] || '').replace(/\\n/g, '\n').trim();

interface Seal {
  key: crypto.KeyObject;
  by: Omit<SealBy, 'reason' | 'contact'>;
  /** The root, for whoever wants to trust it. */
  root: string;
}
let loaded: Seal | null | undefined;

/** The seal, or null when this server has none. */
export function seal(): Seal | null {
  if (loaded !== undefined) return loaded;
  const [keyPem, certs] = [env('LT_SEAL_KEY'), pems(env('LT_SEAL_CERT'))];
  if (!keyPem || !certs.length) return (loaded = null);
  const key = crypto.createPrivateKey(keyPem);
  const own = new crypto.X509Certificate(certs[0]!);
  if (!own.checkPrivateKey(key)) throw new Error('LT_SEAL_KEY is not the key of the first certificate in LT_SEAL_CERT');
  const type = key.asymmetricKeyType;
  if (type !== 'ec' && type !== 'rsa') throw new Error('LT_SEAL_KEY must be an EC or RSA key');
  loaded = {
    key,
    by: {
      chain: certs.map((pem) => new Uint8Array(new crypto.X509Certificate(pem).raw)),
      keyType: type === 'ec' ? 'EC' : 'RSA',
      tsa: process.env.LT_SEAL_TSA || 'https://freetsa.org/tsr',
    },
    root: certs[certs.length - 1],
  };
  return loaded;
}

const HASH = { 'SHA-256': 'sha256', 'SHA-384': 'sha384', 'SHA-512': 'sha512' } as const;

/** The signature over these bytes, as CMS wants it: DER for ECDSA, PKCS#1 v1.5 for RSA. */
export function signBytes(data: Uint8Array, algorithm: keyof typeof HASH): Uint8Array {
  const own = seal();
  if (!own) throw new Error('No seal on this server');
  const hash = HASH[algorithm];
  if (!hash) throw new Error(`Digest ${algorithm} is not used`);
  return new Uint8Array(crypto.sign(hash, data, { key: own.key, dsaEncoding: 'der' }));
}
