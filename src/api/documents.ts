// A person signs a PDF that exists (docs/document-signing.md). Their drawn name and a code to the
// claim go on it, then LinkedTrust's seal; the claim says they signed it. createClaim, next in
// line, signs and saves the claim like every other.

import crypto from 'crypto';
import type { NextFunction, Request, Response } from 'express';
import type { Prisma } from '@prisma/client';
import { AuthRequest } from '../lib/auth';
import { claimUri } from '../lib/addresses';
import { getVerifiedClient } from '../lib/clientAuth';
import { inside } from '../lib/prisma';
import { askedExposure, databaseFor, databaseForFiles } from '../lib/exposure';
import { fetchFile, MAX_FILE, problemWith, store } from '../lib/letter/documents';
import * as jobs from '../lib/letter/jobs';
import { day } from '../lib/letter/letter';
import { digestMultibase, inkPicture, isDocument } from '../lib/media';
import { isClosed } from '../lib/shown';
import { qrSvg } from '../lib/qr';
import { typedName } from '../lib/requests';
import { seal } from '../lib/seal/key';
import { nextClaimId } from './claims';
import { sendPdf } from './letters';

/** What its claims are saved as (LinkedClaims docs/field-reference.md: not an exhaustive list). */
export const SIGNED = 'SIGNED';

/** The document itself, by its bytes (RFC 6920). */
const niUri = (hash: Buffer) => `ni:///sha-256;${hash.toString('base64url')}`;

/** A file's name as it came, without anything a file name can't hold. */
const fileName = (name: unknown): string | null => {
  const clean = typeof name === 'string' ? name.replace(/[\p{C}\\/:*?"<>|]+/gu, ' ').replace(/\s+/g, ' ').trim().slice(-120) : '';
  return clean ? (/\.pdf$/i.test(clean) ? clean : `${clean}.pdf`) : null;
};

const meta = (role: 'original' | 'signed', filename: string, extra: object = {}) =>
  ({ type: 'document', role, contentType: 'application/pdf', filename, ...extra }) as unknown as Prisma.InputJsonValue;

// POST /api/documents/signatures { file, filename, digest, name, ink, exposure }
export async function prepareSignature(req: AuthRequest, res: Response, next: NextFunction): Promise<any> {
  const own = seal();
  if (!own) return res.status(503).json({ error: 'This server has no seal, so it signs no documents.' });
  // An app with its own credentials, or a signed-in account, makes the claim (docs/document-signing.md).
  if (!req.user?.id && !(await getVerifiedClient(req))) return res.status(401).json({ error: 'Send your app’s client credentials, or sign in' });
  const { file, digest, ink } = req.body || {};
  const exposure = askedExposure(req.body);
  if (!exposure) return res.status(400).json({ field: 'exposure', error: 'exposure is PUBLIC or PRIVATE' });

  const pdf = typeof file === 'string' ? Buffer.from(file, 'base64') : Buffer.alloc(0);
  if (!pdf.length) return res.status(400).json({ field: 'file', error: 'Send the PDF, as base64' });
  if (pdf.length > MAX_FILE) return res.status(413).json({ field: 'file', error: 'That file is too large' });
  const hash = crypto.createHash('sha256').update(pdf).digest();
  const came = digestMultibase(hash.toString('hex'));
  // They sign what they read.
  if (digest !== came) return res.status(409).json({ field: 'digest', error: 'This is not the file that was read. Read it again, then sign.', digest: came });
  const filename = fileName(req.body.filename);
  if (!filename) return res.status(400).json({ field: 'filename', error: 'Give the file its name' });
  const name = typedName(req.body.name);
  if (!name) return res.status(400).json({ field: 'name', error: 'Write the name of the person signing' });
  const drawn = ink === undefined || ink === null ? null : await inkPicture(ink);
  if (ink && !drawn) return res.status(400).json({ field: 'ink', error: 'Draw the name again' });

  // Signed already: the same person, the same file.
  const statement = `${name} signed ${filename}.`;
  const there = await inside.claim.findFirst({ where: { subject: niUri(hash), claim: SIGNED, statement }, select: { id: true } });
  if (there) return res.json({ success: true, already: true, claim: { id: there.id } });

  let read;
  try {
    read = await jobs.readUpload(pdf, 1);
  } catch (error) {
    const problem = problemWith(error);
    if (problem) return res.status(400).json({ field: 'file', error: problem });
    throw error;
  }
  if (read.kind !== 'pdf') return res.status(400).json({ field: 'file', error: 'Send a PDF' });

  const now = new Date();
  const closed = exposure !== 'PUBLIC';
  const claimId = await nextClaimId(exposure);
  const address = claimUri(claimId);
  const stamped = await jobs.signPdf(pdf, { name, when: day(now), signed: read.signedInside }, { address, qr: qrSvg(address), ink: drawn });
  const sealed = await jobs.sealPdf(stamped, { ...own.by, reason: `Signed by ${name} on LinkedTrust`, contact: address });

  const [original, signed] = await Promise.all([
    store(pdf, 'documents/original', filename, 'application/pdf', closed),
    store(sealed, 'documents/signed', filename, 'application/pdf', closed),
  ]);
  const signature = drawn ? 'drawn' : read.signedInside ? 'before' : 'typed';
  const row = (kept: { url: string; digest: string }, metadata: Prisma.InputJsonValue) =>
    ({ url: kept.url, digestMultibase: kept.digest, metadata, effectiveDate: now, owner: '', signature: kept.digest });
  req.prepared = {
    claimId,
    evidence: [row(original, meta('original', filename)), row(signed, meta('signed', filename, { signature, sealedBy: 'LinkedTrust Document Seal' }))],
  };
  req.body = {
    subject: niUri(hash),
    claim: SIGNED,
    statement,
    author: name,
    howKnown: 'FIRST_HAND',
    effectiveDate: now.toISOString(),
    exposure,
  };
  return next();
}

// GET /api/documents/root-ca.pem : the root above LinkedTrust's seal, for whoever wants to trust it.
export function getRoot(_req: Request, res: Response): any {
  const own = seal();
  if (!own) return res.status(404).json({ error: 'Not found' });
  return res.type('application/x-pem-file').set('Cache-Control', 'public, max-age=86400').send(`${own.root}\n`);
}

// GET /api/claims/:id/document.pdf : the signed document, byte for byte; ?as=original: as it came.
export async function getDocument(req: Request, res: Response): Promise<any> {
  const claimId = /^\d{1,9}$/.test(req.params.id) ? Number(req.params.id) : 0;
  const db = req.query.token ? databaseForFiles(req) : await databaseFor(req, claimId);
  const [claim, media] = await Promise.all([
    db.claim.findUnique({ where: { id: claimId }, select: { id: true } }),
    db.image.findMany({ where: { claimId }, orderBy: { id: 'desc' } }),
  ]);
  const role = req.query.as === 'original' ? 'original' : 'signed';
  const row = claim && media.find((image) => isDocument(image) && (image.metadata as any).role === role);
  if (!row) return res.status(404).json({ error: 'Not found' });
  return sendPdf(res.set('X-Robots-Tag', 'noindex'), await fetchFile(row.url), (row.metadata as any).filename, isClosed(row.url) ? 'private, no-store' : 'public, max-age=86400', 'document.pdf');
}
