// A recommendation letter, from what its signer sent to the PDF that is the evidence on their claim.
// Written here on a letterhead, or a PDF the person who asked uploaded.

import type { Image, Prisma } from '@prisma/client';
import sharp from 'sharp';
import { inkPicture, isLetter } from '../media';
import { qrSvg } from '../qr';
import { documentOf, fetchFile, MAX_LETTER, pagesOf, RequestDocument, store } from './documents';
import * as jobs from './jobs';

/** The boxes around the words. All of them can stay empty. */
const BOXES = { org: 120, place: 120, web: 160, mail: 160, greeting: 200, closing: 80, title: 300 };
type Box = keyof typeof BOXES;

/** A letter written here, as its page shows it: the same words and pictures as in its PDF. */
export interface Sheet extends Record<Box, string> {
  heading: string;
  logo: string | null;
}
/** Kept with the PDF, in the metadata of its evidence row. */
interface LetterMeta {
  type: 'letter';
  contentType: 'application/pdf';
  filename: string;
  /** drawn, typed (their name in a script), or before: it was on the PDF when it came. */
  signature: 'drawn' | 'typed' | 'before';
  /** The drawn name. */
  ink: string | null;
  /** Hash of the PDF as it came, before the code went on it. */
  original?: string;
  /** Null: the letter came as a PDF. */
  sheet: Sheet | null;
}
export interface Letter {
  pdf: string;
  filename: string;
  signature: LetterMeta['signature'];
  ink: string | null;
  sheet: Sheet | null;
  /** Pictures of the pages, when it came as a PDF. */
  pages: { src: string; width: number; height: number; text: string }[];
}

export const day = (date: Date) => new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }).format(date);

/** One line, or a few for a title, with nothing in it that isn't text. */
const typed = (value: unknown, max: number): string =>
  typeof value === 'string' ? value.replace(/[^\P{C}\n]/gu, '').replace(/[^\S\n]+/g, ' ').replace(/\s*\n\s*/g, '\n').trim().slice(0, max) : '';

/** A logo as the browser sent it, drawn again here, or null when it isn't a picture. */
async function logoPicture(sent: unknown): Promise<Buffer | null> {
  const data = typeof sent === 'string' ? /^data:image\/(?:png|jpeg|webp);base64,([\w+/=]+)$/.exec(sent)?.[1] : null;
  if (!data) return null;
  return sharp(Buffer.from(data, 'base64'), { limitInputPixels: 25_000_000 }).rotate().resize({ width: 900, height: 360, fit: 'inside', withoutEnlargement: true }).png().toBuffer().catch(() => null);
}

/** A picture that was on the letter before it was corrected, and stays: it is named by its address. */
const kept = (sent: unknown, before: string | null | undefined): Promise<Buffer> | null => (before && sent === before ? fetchFile(before) : null);

export type Said = { statement?: string; author: string };
export type Evidence = Omit<Prisma.ImageCreateManyInput, 'claimId'>;
type Wrong = { error: string; changed: true } | { field: string; error: string };

/** What is wrong with a letter before any work is done on it, or null. */
export function letterProblem(sent: any, document: RequestDocument | null): Wrong | null {
  if (sent?.file !== undefined) {
    // They signed what their page showed; the asker may have put another file there since.
    if (document?.kind !== 'pdf' || sent.file !== document.digest) return { changed: true, error: 'The letter above has changed. Read it, then sign.' };
    return null;
  }
  const words = typeof sent?.words === 'string' ? sent.words.trim() : '';
  if (!words) return { field: 'words', error: 'Write the letter' };
  return words.length > MAX_LETTER ? { field: 'words', error: `Up to ${MAX_LETTER} letters` } : null;
}

/**
 * Makes the PDF, saves it, and says what goes on the claim as evidence. The claim's id is taken
 * first, because the code on the letter opens the claim's page.
 */
export async function makeLetter(sent: any, said: Said, about: { address: string; subject: string; documentUrl: string | null; now: Date; before: LetterMeta | null; closed: boolean }): Promise<Evidence> {
  const { address, subject, documentUrl, now, before, closed } = about;
  const when = day(now);
  const inkData = (await kept(sent.ink, before?.ink)) ?? (await inkPicture(sent.ink));
  const marks = { address, qr: qrSvg(address), ink: inkData };
  const filename = `Recommendation letter for ${subject}.pdf`.replace(/[\\/:*?"<>|]+/g, ' ');

  let pdf: Buffer;
  let sheet: Sheet | null = null;
  let signature: LetterMeta['signature'] = inkData ? 'drawn' : 'typed';
  if (sent.file !== undefined) {
    const original = await fetchFile(documentUrl!);
    const signed = sent.signedBefore === true || ((await documentOf(documentUrl!)) as { signedInside?: boolean }).signedInside === true;
    if (signed) signature = 'before';
    pdf = await jobs.signPdf(original, { name: said.author, when, signed }, marks);
  } else {
    const box = Object.fromEntries(Object.entries(BOXES).map(([name, max]) => [name, typed(sent.letter?.[name], max)])) as Record<Box, string>;
    const heading = `Re: ${subject}`;
    const logoData = (await kept(sent.letter?.logo, before?.sheet?.logo)) ?? (await logoPicture(sent.letter?.logo));
    pdf = await jobs.writeLetter(
      {
        heading, when, name: said.author, org: box.org, greeting: box.greeting, closing: box.closing,
        contact: [box.place, box.web, box.mail].filter(Boolean),
        paragraphs: said.statement!.split(/\n\s*\n/),
        role: box.title.split('\n').filter(Boolean),
      },
      logoData,
      marks
    );
    sheet = { ...box, heading, logo: await part(logoData, 'logo.png', closed) };
  }
  const { url, digest } = await store(pdf, 'letters/signed', filename, 'application/pdf', closed);
  if (!closed) pagesOf(url, pdf).catch(console.error); // ready by the time someone looks
  const ink = signature === 'drawn' ? await part(inkData, 'name.png', closed) : null;
  const metadata: LetterMeta = { type: 'letter', contentType: 'application/pdf', filename, signature, ink, sheet, ...(sent.file !== undefined && { original: sent.file }) };
  return { url, digestMultibase: digest, metadata: metadata as unknown as Prisma.InputJsonValue, effectiveDate: now, owner: '', signature: digest };
}

const part = async (picture: Buffer | null, name: string, closed: boolean): Promise<string | null> => (picture ? (await store(picture, 'letters/parts', name, 'image/png', closed)).url : null);

/** What is kept with the newest letter among a claim's evidence. */
export function letterOn(media: Image[]): LetterMeta | null {
  const row = media.filter(isLetter).sort((a, b) => a.id - b.id).pop();
  return row ? (row.metadata as unknown as LetterMeta) : null;
}

/** A letter on a claim, as its page shows it. `pass`: for a reader whose files open by an address of their own. */
export async function letterOf(claimId: number, row: Image, pass: string | null): Promise<Letter> {
  const { filename, signature, ink, sheet } = row.metadata as unknown as LetterMeta;
  const at = `/api/claims/${claimId}/letter`;
  const pages = sheet ? [] : await pagesOf(row.url);
  const query = `?v=${row.id}${pass ? `&${pass}` : ''}`;
  return { pdf: `${at}.pdf${query}`, filename, signature, ink, sheet, pages: pages.map((page, i) => ({ ...page, src: `${at}/${i + 1}.jpg${query}` })) };
}
