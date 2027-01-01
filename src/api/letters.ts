// The files of recommendation letters (lib/letter): what the person who asked puts with their
// request, the pages of it as pictures, and the signed PDF of a finished letter.

import type { Request, Response, NextFunction } from 'express';
import type { TestimonialRequest } from '@prisma/client';
import multer from 'multer';
import { databaseFor, databaseForFiles } from '../lib/exposure';
import { prisma } from '../lib/prisma';
import { isClosed } from '../lib/shown';
import { documentOf, fetchFile, keepDocument, MAX_FILE, pageFile, problemWith, shown } from '../lib/letter/documents';
import { isLetter } from '../lib/media';
import { KEY_HEADER, keyHash } from '../lib/requests';
import { viewNamed } from '../views';
import { requestFor } from './requestViews';

const NOT_FOUND = { error: 'Not found' };
const DAY = 'public, max-age=86400';

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_FILE, files: 1, fields: 2 } }).single('document');
/** Takes the file in, and says it plainly when it is too large. */
export function readFile(req: Request, res: Response, next: NextFunction): void {
  upload(req, res, (error: any) => {
    if (!error) return next();
    if (error.code === 'LIMIT_FILE_SIZE') return void res.status(413).json({ field: 'document', error: 'That file is too large. It can be up to 10 MB.' });
    return void res.status(400).json({ field: 'document', error: 'That file didn’t upload. Try again.' });
  });
}

/** The request, for whoever holds its asker's key. */
async function ownRequest(req: Request): Promise<TestimonialRequest | null> {
  const request = await requestFor(req.params.token);
  const key = keyHash(req.headers[KEY_HEADER]);
  return request && viewNamed(request.view)?.letter && key && request.ownerKeyHash === key ? request : null;
}

/** Only the asker sends a file, so nothing is read before their key is checked. */
export async function checkAsker(req: Request, res: Response, next: NextFunction): Promise<any> {
  return (await ownRequest(req)) ? next() : res.status(404).json(NOT_FOUND);
}

// PUT /api/testimonial-requests/:token/document : a PDF of the letter, or a draft of it.
export async function putDocument(req: Request, res: Response): Promise<any> {
  const request = await ownRequest(req);
  if (!request) return res.status(404).json(NOT_FOUND);
  if (!req.file) return res.status(400).json({ field: 'document', error: 'Choose a file' });
  try {
    // Browsers send the name as UTF-8; multer reads it as latin1.
    const kept = await keepDocument(req.file.buffer, Buffer.from(req.file.originalname || '', 'latin1').toString('utf8'));
    await prisma.testimonialRequest.update({ where: { id: request.id }, data: { documentUrl: kept.url } });
    return res.json({ document: shown(req.params.token, kept.document) });
  } catch (error) {
    const problem = problemWith(error);
    if (!problem) throw error;
    return res.status(400).json({ field: 'document', error: problem });
  }
}

// DELETE /api/testimonial-requests/:token/document
export async function removeDocument(req: Request, res: Response): Promise<any> {
  const request = await ownRequest(req);
  if (!request) return res.status(404).json(NOT_FOUND);
  await prisma.testimonialRequest.update({ where: { id: request.id }, data: { documentUrl: null } });
  return res.json({ document: null });
}

export function sendPdf(res: Response, file: Buffer, name: string, cache: string, plain = 'letter.pdf'): Response {
  return res
    .type('pdf')
    .set('Cache-Control', cache)
    .set('X-Content-Type-Options', 'nosniff')
    // helmet's policy is for pages; browsers read a PDF with a plugin of their own.
    .set('Content-Security-Policy', "frame-ancestors 'self'")
    .set('Content-Disposition', `inline; filename="${plain}"; filename*=UTF-8''${encodeURIComponent(name)}`)
    .send(file);
}

// GET /api/testimonial-requests/:token/document.pdf and /document/:page.jpg : for whoever has the link.
export async function getDocument(req: Request, res: Response): Promise<any> {
  const request = await requestFor(req.params.token);
  const url = request?.documentUrl;
  const document = url ? await documentOf(url) : null;
  if (document?.kind !== 'pdf') return res.status(404).json(NOT_FOUND);
  res.set('X-Robots-Tag', 'noindex');
  if (req.params.page === undefined) return sendPdf(res, await fetchFile(url!), document.name, 'no-store');
  const page = await pageFile(url!, Number(req.params.page));
  return page ? res.set('Cache-Control', 'private, max-age=86400').sendFile(page) : res.status(404).json(NOT_FOUND);
}

/** The newest letter on a claim. Its file outlives a deleted claim; its address does not. */
async function letterRow(req: Request) {
  const claimId = /^\d{1,9}$/.test(req.params.id) ? Number(req.params.id) : 0;
  const db = req.query.token ? databaseForFiles(req) : await databaseFor(req, claimId);
  const [claim, media] = await Promise.all([
    db.claim.findUnique({ where: { id: claimId }, select: { id: true } }),
    db.image.findMany({ where: { claimId }, orderBy: { id: 'desc' } }),
  ]);
  return (claim && media.find(isLetter)) || null;
}

// GET /api/claims/:id/letter.pdf : the file whose hash is on the claim, byte for byte.
export async function getLetter(req: Request, res: Response): Promise<any> {
  const row = await letterRow(req);
  if (!row) return res.status(404).json(NOT_FOUND);
  return sendPdf(res.set('X-Robots-Tag', 'noindex'), await fetchFile(row.url), (row.metadata as any).filename, isClosed(row.url) ? 'private, no-store' : DAY);
}

// GET /api/claims/:id/letter/:page.jpg
export async function getLetterPage(req: Request, res: Response): Promise<any> {
  const row = await letterRow(req);
  // Page pictures are made for the letter's own page, which a private one does not have.
  const page = row && !isClosed(row.url) && (await pageFile(row.url, Number(req.params.page)));
  return page ? res.set('X-Robots-Tag', 'noindex').set('Cache-Control', DAY).sendFile(page) : res.status(404).json(NOT_FOUND);
}
