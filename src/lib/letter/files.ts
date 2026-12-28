// Reading, writing and signing the files of a recommendation letter. These run in a process of
// their own (jobs.ts): the files come from anyone, and a bad one must not stop the server.

import path from 'path';
import zlib from 'zlib';
import { PDFiumLibrary } from '@hyzyla/pdfium';
import { NodeCompiler } from '@myriaddreamin/typst-ts-node-compiler';
import mammoth from 'mammoth';
import { PDFDict, PDFDocument, PDFName } from 'pdf-lib';
import sharp from 'sharp';

export const MAX_PAGES = 10;
/** Wide enough to read a page on a phone, zoomed in. */
const PAGE_PIXELS = 1240;
const MAX_UNPACKED = 40 * 1024 * 1024;

/** Something is wrong with the file, said to the person who chose it. */
export class FileProblem extends Error {}

/** What a person uploaded: a PDF to sign as it is, or words to start the letter from. */
export type Upload =
  | { kind: 'pdf'; pages: { width: number; height: number }[]; signedInside: boolean }
  | { kind: 'text'; text: string };

/** What goes on the letterhead and around the words. The same fields are kept beside the PDF. */
export interface LetterText {
  heading: string;
  when: string;
  org: string;
  contact: string[];
  greeting: string;
  paragraphs: string[];
  closing: string;
  name: string;
  role: string[];
}
export interface Marks {
  /** The page the code opens, and the code. */
  address: string;
  qr: string;
  /** The signer's drawn name, as a PNG. Null: their typed name in a script. */
  ink: Buffer | null;
}

// ── Reading what was uploaded ────────────────────────────────────────────────

const isPdf = (file: Buffer) => file.subarray(0, 1024).includes('%PDF-');
const isZip = (file: Buffer) => file.subarray(0, 4).equals(Buffer.from('PK\x03\x04', 'latin1'));

/** A signature made by a PDF program covers the file's exact bytes, so nothing can be added to it. */
const signedInside = (pdf: Buffer) => /\/ByteRange\s*\[/.test(pdf.toString('latin1'));

/** Unpacks every part of a zip within a limit, so that a small file can't fill the memory later. */
function checkZip(file: Buffer): void {
  const end = file.lastIndexOf(Buffer.from('PK\x05\x06', 'latin1'));
  if (end < 0) throw new FileProblem('unreadable');
  let left = MAX_UNPACKED;
  let at = file.readUInt32LE(end + 16);
  for (let n = file.readUInt16LE(end + 10); n > 0; n--) {
    if (file.readUInt32LE(at) !== 0x02014b50) throw new FileProblem('unreadable');
    const [method, packed, start] = [file.readUInt16LE(at + 10), file.readUInt32LE(at + 20), file.readUInt32LE(at + 42)];
    const data = start + 30 + file.readUInt16LE(start + 26) + file.readUInt16LE(start + 28);
    if (method === 8) left -= zlib.inflateRawSync(file.subarray(data, data + packed), { maxOutputLength: Math.max(1, left) }).length;
    else left -= packed;
    if (left <= 0) throw new FileProblem('too-long');
    at += 46 + file.readUInt16LE(at + 28) + file.readUInt16LE(at + 30) + file.readUInt16LE(at + 32);
  }
}

const tidy = (text: string) =>
  text.replace(/\r\n?/g, '\n').replace(/[^\S\n]+/g, ' ').replace(/ ?\n ?/g, '\n').replace(/\n{3,}/g, '\n\n').replace(/[^\P{C}\n]/gu, '').trim();

async function wordText(file: Buffer): Promise<string> {
  checkZip(file);
  const { value } = await mammoth.convertToHtml({ buffer: file }, { convertImage: mammoth.images.imgElement(async () => ({ src: '' })) });
  return value
    .replace(/<br ?\/?>/g, '\n')
    .replace(/<\/t[dh]>/g, ' ')
    .replace(/<\/(p|h\d|li|tr|table)>/g, '\n\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&');
}

/** What is in an uploaded file. Throws a FileProblem when it can't be used. */
export async function readUpload(file: Buffer, maxText: number): Promise<Upload> {
  if (isPdf(file)) {
    const pages = await withPdf(file, (doc) => [...doc.pages()].map((page) => {
      const { originalWidth: width, originalHeight: height } = page.getOriginalSize();
      return { width, height };
    }));
    const kept = signedInside(file);
    // The signature is added with this library, so it has to be able to open the file too.
    if (!kept) await openToSign(file);
    return { kind: 'pdf', pages, signedInside: kept };
  }
  let text: string;
  if (isZip(file)) {
    text = tidy(await wordText(file).catch((error) => { throw error instanceof FileProblem ? error : new FileProblem('unreadable'); }));
  } else {
    try {
      text = tidy(new TextDecoder('utf-8', { fatal: true }).decode(file));
    } catch {
      throw new FileProblem('unreadable');
    }
  }
  if (!text) throw new FileProblem('empty');
  if (text.length > maxText) throw new FileProblem('too-long');
  return { kind: 'text', text };
}

type Doc = Awaited<ReturnType<Awaited<ReturnType<typeof PDFiumLibrary.init>>['loadDocument']>>;
async function withPdf<T>(file: Buffer, work: (doc: Doc) => T | Promise<T>): Promise<T> {
  const library = await PDFiumLibrary.init();
  try {
    const doc = await library.loadDocument(file).catch((error) => { throw new FileProblem(/password|security/i.test(String(error)) ? 'locked' : 'unreadable'); });
    if (doc.getPageCount() > MAX_PAGES) throw new FileProblem('too-long');
    return await work(doc);
  } finally {
    library.destroy();
  }
}

/** Every page as a picture. */
export async function pagePictures(pdf: Buffer): Promise<{ data: Buffer; width: number; height: number }[]> {
  return withPdf(pdf, async (doc) => {
    const pictures = [];
    for (const page of doc.pages()) {
      const { originalWidth, originalHeight } = page.getOriginalSize();
      // A very tall page is drawn no larger than two ordinary ones.
      const scale = Math.min(PAGE_PIXELS / originalWidth, (PAGE_PIXELS * 2.6) / originalHeight);
      const { data } = await page.render({
        scale,
        renderFormFields: true,
        render: ({ data: raw, width, height }) => sharp(raw, { raw: { width, height, channels: 4 } }).flatten({ background: '#fff' }).jpeg({ quality: 84, mozjpeg: true }).toBuffer(),
      });
      const { width = 0, height = 0 } = await sharp(data).metadata();
      pictures.push({ data: Buffer.from(data), width, height });
    }
    return pictures;
  });
}
// ── Writing a letter ─────────────────────────────────────────────────────────

const ASSETS = path.join(process.cwd(), 'assets');
let compiler: NodeCompiler | undefined;

function typeset(template: 'letter' | 'stamp', data: object, files: Record<string, Buffer | null>) {
  // Its own fonts, and the system's for other scripts.
  compiler ??= NodeCompiler.create({ workspace: path.join(ASSETS, 'letter'), fontArgs: [{ fontPaths: [path.join(ASSETS, 'fonts', 'letter')] }] });
  compiler.resetShadow();
  for (const [name, content] of Object.entries(files)) if (content) compiler.mapShadow(path.join(ASSETS, 'letter', name), content);
  const made = compiler.compile({ mainFilePath: path.join(ASSETS, 'letter', `${template}.typ`), inputs: { letter: JSON.stringify(data) } });
  if (!made.result) throw new Error(`Could not typeset the ${template}: ${JSON.stringify(made.takeError()?.shortDiagnostics)}`);
  return { pdf: compiler.pdf(made.result), pages: made.result.numOfPages };
}

export async function writeLetter(letter: LetterText, logo: Buffer | null, marks: Marks): Promise<Buffer> {
  const data = { ...letter, head: letter.org || letter.name, title: letter.heading, logo: !!logo, ink: !!marks.ink, address: marks.address };
  const files = { 'logo.png': logo, 'ink.png': marks.ink, 'qr.svg': Buffer.from(marks.qr) };
  // One page in a larger type when it fits.
  const large = typeset('letter', { ...data, size: 12 }, files);
  return large.pages === 1 ? large.pdf : typeset('letter', { ...data, size: 11 }, files).pdf;
}

// ── Signing a PDF that was uploaded ──────────────────────────────────────────

async function openToSign(pdf: Buffer): Promise<PDFDocument> {
  try {
    return await PDFDocument.load(pdf, { updateMetadata: false });
  } catch (error) {
    throw new FileProblem(/encrypt/i.test(String(error)) ? 'locked' : 'unreadable');
  }
}

const EDGE = 28; // what printers cut off, and where page numbers stand
const AIR = { name: 14, code: 24 }; // between the letter and what is added
const CODE = 68;

/** What is where on a page. One pixel is one point. */
class Seen {
  constructor(private data: Uint8Array, readonly width: number, readonly height: number) {}
  static of(pdf: Buffer, pageIndex: number): Promise<Seen> {
    return withPdf(pdf, async (doc) => {
      let seen: Seen | undefined;
      await doc.getPage(pageIndex).render({
        scale: 1,
        renderFormFields: true,
        render: async ({ data, width, height }) => {
          seen = new Seen(Uint8Array.from(data), width, height);
          return data;
        },
      });
      return seen!;
    });
  }
  /** Is there anything between these edges? A stretch of one plain color is nothing. */
  private anything(x0: number, x1: number, y0: number, y1: number): boolean {
    let [low, high] = [255, 0];
    for (let y = Math.max(0, y0); y < Math.min(this.height, y1); y++) {
      for (let x = Math.max(0, Math.floor(x0)); x < Math.min(this.width, Math.ceil(x1)); x++) {
        for (let c = 0; c < 3; c++) {
          const v = this.data[(y * this.width + x) * 4 + c];
          if (v < low) low = v;
          if (v > high) high = v;
        }
      }
    }
    return high - low > 16;
  }
  /** For each point down the page, is there anything between two edges? */
  rows = (x0: number, x1: number) => Array.from({ length: this.height }, (_, y) => this.anything(x0, x1, y, y + 1));
  /** How far in the text begins, on its left and on its right. */
  sides(): [number, number] {
    const [least, most] = [36, Math.min(108, this.width / 4)];
    const inked = (x: number) => this.anything(x, x + 1, 0, this.height);
    let [left, right] = [least, least];
    while (left < most && !inked(left)) left++;
    while (right < most && !inked(this.width - 1 - right)) right++;
    return [left, right];
  }
}

/** The lowest blank stretch this tall that comes after something: how far down it starts, or null. */
function roomBelow(rows: boolean[], tall: number, air: number): number | null {
  const bottom = rows.length - EDGE;
  let end = bottom;
  for (let y = bottom - 1; y >= 0; y--) {
    if (!rows[y]) continue;
    if (end - (y + 1) >= tall + air) return y + 1;
    end = y;
  }
  return null;
}

/** Programs inside a PDF run when it is opened. A letter has no use for them. */
function dropPrograms(doc: PDFDocument): void {
  for (const name of ['OpenAction', 'AA']) doc.catalog.delete(PDFName.of(name));
  const names = doc.catalog.lookupMaybe(PDFName.of('Names'), PDFDict);
  names?.delete(PDFName.of('JavaScript'));
}

/**
 * The PDF with the signer's name and the code on it, in blank space under the letter's last lines,
 * or on a page of its own when there is none. `signed`: their signature is on it already, so only
 * the code is added. A file that a PDF program signed comes back as it was.
 */
export async function signPdf(pdf: Buffer, by: { name: string; when: string; signed: boolean }, marks: Marks): Promise<Buffer> {
  if (signedInside(pdf)) return pdf;
  const doc = await openToSign(pdf);
  dropPrograms(doc);
  const last = doc.getPageCount() - 1;
  const page = doc.getPage(last);
  const box = page.getCropBox();
  // A page that is stored turned has its own idea of down.
  const seen = page.getRotation().angle % 360 === 0 ? await Seen.of(pdf, last) : null;
  const [left, right] = seen?.sides() ?? [72, 72];
  const width = by.signed ? CODE : box.width - left - right;
  const strip = typeset(
    'stamp',
    { width, signed: by.signed, name: by.name, role: [by.when], ink: !!marks.ink, address: marks.address },
    { 'ink.png': marks.ink, 'qr.svg': Buffer.from(marks.qr) }
  );
  const [added] = await doc.embedPdf(strip.pdf);

  const x = box.width - right - width;
  const air = by.signed ? AIR.code : AIR.name;
  const down = seen && roomBelow(by.signed ? seen.rows(x - 8, x + width + 8) : seen.rows(0, box.width), added.height, air);
  if (down === null) {
    const extra = doc.addPage([box.width, box.height]);
    extra.drawPage(added, { x, y: box.height - 72 - added.height, width, height: added.height });
  } else {
    page.drawPage(added, { x: box.x + x, y: box.y + box.height - down - air - added.height, width, height: added.height });
  }
  return Buffer.from(await doc.save());
}
