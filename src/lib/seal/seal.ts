// The seal: a PAdES signature inside a PDF, with a timestamp (docs/document-signing.md).
// This part runs where the file is read (lib/letter/jobs.ts), and holds no key: `sign` asks the
// process that has it.

import type { DigestAlgorithm } from '@libpdf/core';

export interface SealBy {
  /** DER: the seal certificate, then the certificates above it. */
  chain: Uint8Array[];
  keyType: 'RSA' | 'EC';
  /** Said inside the signature. */
  reason: string;
  contact: string;
  /** RFC 3161 timestamp authority. */
  tsa: string;
}
export type SignBytes = (data: Uint8Array, algorithm: DigestAlgorithm) => Promise<Uint8Array>;

export async function sealPdf(pdf: Buffer, by: SealBy, sign: SignBytes): Promise<Buffer> {
  // ESM only; loaded when a seal is asked for.
  const { PDF, HttpTimestampAuthority } = require('@libpdf/core') as typeof import('@libpdf/core');
  const [certificate, ...certificateChain] = by.chain;
  const signer = {
    certificate,
    certificateChain,
    keyType: by.keyType,
    signatureAlgorithm: by.keyType === 'EC' ? ('ECDSA' as const) : ('RSASSA-PKCS1-v1_5' as const),
    sign,
  };
  const doc = await PDF.load(new Uint8Array(pdf));
  const { bytes } = await doc.sign({
    signer,
    reason: by.reason,
    contactInfo: by.contact,
    level: 'B-T',
    timestampAuthority: new HttpTimestampAuthority(by.tsa),
    estimatedSize: 24576,
  });
  return Buffer.from(bytes);
}
