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
  | { kind: 'pdf'; signedInside: boolean }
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
    await withPdf(file, () => undefined);
    const kept = signedInside(file);
    // The signature is added with this library, so it has to be able to open the file too.
    if (!kept) await openToSign(file);
    return { kind: 'pdf', signedInside: kept };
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
export async function pagePictures(pdf: Buffer): Promise<{ data: Buffer; width: number; height: number; text: string }[]> {
  return withPdf(pdf, async (doc) => {
    const pictures = [];
    for (const page of doc.pages()) {
      const { originalWidth, originalHeight } = page.getOriginalSize();
      // A very tall page is drawn no larger than two ordinary ones.
      const scale = Math.min(PAGE_PIXELS / originalWidth, (PAGE_PIXELS * 2.6) / originalHeight);
      const text = tidy(page.getText()); // drawing a page closes it
      const { data } = await page.render({
        scale,
        renderFormFields: true,
        render: ({ data: raw, width, height }) => sharp(raw, { raw: { width, height, channels: 4 } }).flatten({ background: '#fff' }).jpeg({ quality: 84, mozjpeg: true }).toBuffer(),
      });
      const { width = 0, height = 0 } = await sharp(data).metadata();
      pictures.push({ data: Buffer.from(data), width, height, text });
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

/** As many times wider than high as the page shows it across (trust_claim src/requestPath/LetterView.tsx). */
const BANNER = 4;

export async function writeLetter(letter: LetterText, logo: Buffer | null, marks: Marks): Promise<Buffer> {
  // A whole letterhead as one picture stands alone, across the page.
  const { width = 0, height = 1 } = logo ? await sharp(logo).metadata() : {};
  const banner = width / height >= BANNER;
  const data = { ...letter, head: letter.org || (banner ? '' : letter.name), title: letter.heading, logo: !!logo, banner, ink: !!marks.ink, address: marks.address };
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

interface Line { top: number; bottom: number; left: number; right: number }

/**
 * Where a letter leaves room to sign by hand: between a short closing and the printed name, which
 * begins at the same place on its line. The highest such gap, so that a page number is not a name.
 */
export function signingGap(lines: Line[], width: number): { top: number; bottom: number; left: number } | null {
  for (let i = 1; i < lines.length; i++) {
    const [closing, name] = [lines[i - 1], lines[i]];
    const tall = name.top - closing.bottom;
    const short = (line: Line) => line.right - line.left < width * 0.42;
    const block = lines.slice(i).findIndex((line, n, rest) => n > 0 && line.top - rest[n - 1].bottom > GAP.least);
    const under = block < 0 ? lines.length - i : block;
    if (tall >= GAP.least && tall <= GAP.most && short(closing) && short(name) && Math.abs(closing.left - name.left) <= 8 && under <= 6 && lines.length - i <= 9) {
      return { top: closing.bottom, bottom: name.top, left: name.left };
    }
  }
  return null;
}
const GAP = { least: 26, most: 150 };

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
  /** The lines on the page: how far down each begins and ends, and where its ink begins and ends. */
  lines(): Line[] {
    const lines: { top: number; bottom: number }[] = [];
    this.rows(0, this.width).forEach((inked, y) => {
      const last = lines[lines.length - 1];
      if (!inked) return;
      if (last?.bottom === y) last.bottom = y + 1;
      else lines.push({ top: y, bottom: y + 1 });
    });
    return lines.map(({ top, bottom }) => {
      const inked = (x: number) => this.anything(x, x + 1, top, bottom);
      let [left, right] = [0, this.width - 1];
      while (left < right && !inked(left)) left++;
      while (right > left && !inked(right)) right--;
      return { top, bottom, left, right };
    });
  }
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

/**
 * Where the code stands, on the right. When no line of the letter reaches that far there is nothing
 * for it to come after, so it stands beside the signature, or under the last line.
 */
function roomBeside(seen: Seen, rows: boolean[], tall: number, signedAt?: number): number | null {
  if (rows.some(Boolean)) return roomBelow(rows, tall, AIR.code);
  const lowest = rows.length - EDGE - tall - AIR.code;
  return Math.min(signedAt ?? seen.rows(0, seen.width).lastIndexOf(true) + 1, lowest);
}

/**
 * A line printed to sign on: a run of underscores on the last page, on the signer's line or just
 * above their printed name ("By: ________" then "Name: ..."). In points from the top of the page.
 * The lowest such line, as documents put the signature last.
 */
async function signingLine(pdf: Buffer, pageIndex: number, name: string): Promise<{ left: number; right: number; base: number } | null> {
  return withPdf(pdf, (doc) => {
    const page = doc.getPage(pageIndex) as any;
    const pdfium = page.module;
    const height = page.getOriginalSize().originalHeight;
    const text = pdfium._FPDFText_LoadPage(page.pageIdx);
    if (!text) return null;
    const box = pdfium.wasmExports.malloc(32);
    try {
      const chars: { c: string; left: number; right: number; top: number; base: number }[] = [];
      for (let i = 0, n = pdfium._FPDFText_CountChars(text); i < n; i++) {
        pdfium._FPDFText_GetCharBox(text, i, box, box + 8, box + 16, box + 24);
        const [left, right, bottom, top] = new Float64Array(pdfium.HEAPU8.slice(box, box + 32).buffer);
        chars.push({ c: String.fromCharCode(pdfium._FPDFText_GetUnicode(text, i)), left, right, top: height - top, base: height - bottom });
      }
      // The lines of text, as runs of characters.
      const lines: (typeof chars)[] = [];
      for (const ch of chars) {
        if (ch.c === '\r' || ch.c === '\n') { lines.push([]); continue; }
        (lines[lines.length - 1] ?? (lines[0] = [])).push(ch);
      }
      const words = lines.map((line) => line.map((ch) => ch.c).join(''));
      for (let i = lines.length - 1; i >= 0; i--) {
        const run = /_{8,}/.exec(words[i]);
        if (!run) continue;
        const near = words.slice(i, i + 3).join(' ');
        if (!nameIsOn(near, name)) continue;
        const under = lines[i].slice(run.index, run.index + run[0].length);
        return { left: under[0].left, right: under[under.length - 1].right, base: Math.max(...under.map((ch) => ch.base)) };
      }
      return null;
    } finally {
      pdfium.wasmExports.free(box);
      pdfium._FPDFText_ClosePage(text);
    }
  });
}

/** Programs inside a PDF run when it is opened. A letter has no use for them. */
function dropPrograms(doc: PDFDocument): void {
  for (const name of ['OpenAction', 'AA']) doc.catalog.delete(PDFName.of(name));
  const names = doc.catalog.lookupMaybe(PDFName.of('Names'), PDFDict);
  names?.delete(PDFName.of('JavaScript'));
}

/** Is the signer's name printed here? People leave out a middle name or a title, so the last part of it decides. */
const nameIsOn = (text: string, name: string) => {
  const plain = (t: string) => t.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
  const last = plain(name).split(/[^\p{L}'’-]+/u).filter((part) => part.length > 1).pop();
  return !!last && plain(text).split(/[^\p{L}'’-]+/u).includes(last);
};

/**
 * The PDF as its signer leaves it. The signature goes over the printed name when the letter has a
 * gap for one; without a gap, their name goes with it under the last lines, or on a page of its
 * own when there is no room. The code stands at the right. `signed`: their signature is on it
 * already, so only the code is added. A file that a PDF program signed comes back as it was.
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

  const text = seen && !by.signed ? await withPdf(pdf, (d) => d.getPage(last).getText()) : '';
  const gap = seen && nameIsOn(text, by.name) ? signingGap(seen.lines(), box.width) : null;
  const line = seen && !gap && !by.signed ? await signingLine(pdf, last, by.name) : null;
  // Word for word, or a middle name was added since.
  const printed = text.replace(/\s+/g, ' ').includes(by.name);

  const files = { 'ink.png': marks.ink, 'qr.svg': Buffer.from(marks.qr) };
  const strip = async (shows: 'all' | 'code' | 'ink', width: number) => {
    const { pdf: made } = typeset('stamp', { shows, width, name: by.name, who: gap && !printed ? by.name : '', when: by.signed ? '' : by.when, role: [], ink: !!marks.ink, address: marks.address }, files);
    return (await doc.embedPdf(made))[0];
  };
  type Strip = Awaited<ReturnType<typeof strip>>;
  const put = (what: Strip, x: number, down: number, scale = 1) => {
    const [width, height] = [what.width * scale, what.height * scale];
    page.drawPage(what, { x: box.x + x, y: box.y + box.height - down - height, width, height });
  };
  const putOnNewPage = (what: Strip) => {
    const extra = doc.addPage([box.width, box.height]);
    extra.drawPage(what, { x: box.width - right - what.width, y: box.height - 72 - what.height });
  };

  if (line) {
    // Their ink stands on the line, as a pen would.
    const ink = await strip('ink', 0);
    const scale = Math.min(1, 40 / ink.height, (line.right - line.left) / ink.width);
    put(ink, line.left, line.base - ink.height * scale + 4, scale);
    const code = await strip('code', 0);
    const x = box.width - right - code.width;
    const down = roomBeside(seen!, seen!.rows(x - 8, x + code.width + 8), code.height, line.base);
    if (down === null) putOnNewPage(code);
    else put(code, x, down + AIR.code);
  } else if (gap || by.signed) {
    if (gap) {
      const ink = await strip('ink', 0);
      const tall = gap.bottom - gap.top;
      const scale = Math.min(1, (tall - 4) / ink.height, 220 / ink.width);
      put(ink, gap.left, gap.top + (tall - ink.height * scale) / 2, scale);
    }
    const code = await strip('code', 0);
    const x = box.width - right - code.width;
    const down = seen && roomBeside(seen, seen.rows(x - 8, x + code.width + 8), code.height, gap?.top);
    if (down === null) putOnNewPage(code);
    else put(code, x, down + AIR.code);
  } else {
    const all = await strip('all', box.width - left - right);
    const down = seen && roomBelow(seen.rows(0, box.width), all.height, AIR.name);
    if (down === null) putOnNewPage(all);
    else put(all, left, down + AIR.name);
  }
  return Buffer.from(await doc.save());
}
