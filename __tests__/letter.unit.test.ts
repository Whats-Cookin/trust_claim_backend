// Letters: what an uploaded file may be, and what signing one does to it.
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { FileProblem, pagePictures, readUpload, signingGap, signPdf, writeLetter } from '../src/lib/letter/files';
import { letterProblem } from '../src/lib/letter/letter';
import type { RequestDocument } from '../src/lib/letter/documents';
import { qrSvg } from '../src/lib/qr';

const address = 'https://example.org/letter/77';
const marks = { address, qr: qrSvg(address), ink: null };
const by = { name: 'Grace Hopper', when: '28 December 2026', signed: false };

/** A page with a line of text at each of these heights, counted from the bottom in points. */
async function pdf(...heights: number[]): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([612, 792]);
  const font = await doc.embedFont(StandardFonts.TimesRoman);
  heights.forEach((y) => page.drawText('She was easy to guide, and showed initiative in everything she did for the team.', { x: 72, y, size: 11, font }));
  return Buffer.from(await doc.save());
}
const lines = (from: number, to: number) => Array.from({ length: Math.floor((from - to) / 16) + 1 }, (_, i) => from - i * 16);
const pagesIn = async (file: Buffer) => (await PDFDocument.load(file)).getPageCount();
const problem = (work: Promise<unknown>) => work.then(() => null, (e) => (e instanceof FileProblem ? e.message : e));

describe('signing a PDF', () => {
  it('uses the blank space under the last lines, above a footer', async () => {
    const signed = await signPdf(await pdf(...lines(720, 400), 40), by, marks);
    expect(await pagesIn(signed)).toBe(1);
    const [page] = await pagePictures(signed);
    expect(page.text).toContain('Grace Hopper');
    expect(page.text).toContain('28 December 2026');
  });
  it('adds a page when there is no room', async () => {
    expect(await pagesIn(await signPdf(await pdf(...lines(740, 40)), by, marks))).toBe(2);
  });
  it('goes in the gap over a printed name, and leaves the name printed once', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    [['She was easy to guide, and showed initiative in everything she did for the team.', 700], ['Sincerely,', 660], ['Grace Hopper', 600], ['Director', 584], ['Page 1', 60]].forEach(([line, y]) => page.drawText(line as string, { x: 72, y: y as number, size: 11 }));
    const file = Buffer.from(await doc.save());
    const words = async (name: string) => (await pagePictures(await signPdf(file, { ...by, name }, marks)))[0].text;
    // The script on top of it, and the name as it was printed.
    expect((await words('Grace Hopper')).match(/Hopper/g)).toHaveLength(2);
    // A name that is printed another way stands beside the date as well.
    expect((await words('Grace B. Hopper')).match(/Grace B. Hopper/g)).toHaveLength(2);
    expect(await words('Grace B. Hopper')).toContain('Signed 28 December 2026');
    // Somebody else's name goes under it, in full.
    expect((await words('Ada Lovelace')).match(/Lovelace/g)).toHaveLength(2);
  }, 30000); // signs and draws four letters
  it.each([false, true])('keeps a letter of short lines on its page (signed before: %s)', async (signed) => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    [['To whom it may concern,', 700], ['I recommend her.', 670], ['Sincerely,', 640], ['Grace Hopper', 580]].forEach(([line, y]) => page.drawText(line as string, { x: 72, y: y as number, size: 11 }));
    const pages = await pagePictures(await signPdf(Buffer.from(await doc.save()), { ...by, signed }, marks));
    expect(pages).toHaveLength(1);
    expect(pages[0].text).toContain('example.org/letter/77');
  });
  it('adds the code alone when their signature is there already', async () => {
    const [page] = await pagePictures(await signPdf(await pdf(...lines(720, 400)), { ...by, signed: true }, marks));
    expect(page.text).not.toContain('Grace Hopper');
  });
  it('leaves a file that a PDF program signed byte for byte', async () => {
    const file = Buffer.concat([await pdf(700), Buffer.from('\n% /ByteRange [0 1 2 3]')]);
    expect(await signPdf(file, by, marks)).toEqual(file);
  });
});

describe('the gap for a signature', () => {
  const line = (top: number, left: number, right: number) => ({ top, bottom: top + 10, left, right });
  const words = line(100, 72, 540);
  it.each([
    ['between a closing and a name', [words, line(120, 72, 130), line(180, 72, 150), line(196, 72, 120)], 130],
    ['not between paragraphs', [words, line(150, 72, 540), line(200, 72, 540)], null],
    ['not over a page number in the middle', [words, line(120, 72, 130), line(180, 300, 330)], null],
    ['not where there is no gap', [words, line(120, 72, 130), line(136, 72, 150)], null],
  ])('%s', (_, lines, top) => {
    expect(signingGap(lines, 612)?.top ?? null).toBe(top);
  });
});

describe('an uploaded file', () => {
  it('is a PDF to sign, or words to start from', async () => {
    expect(await readUpload(await pdf(700), 100)).toEqual({ kind: 'pdf', signedInside: false });
    expect(await readUpload(Buffer.from('Dear all,\r\n\r\n\r\nShe is good.  \n'), 100)).toEqual({ kind: 'text', text: 'Dear all,\n\nShe is good.' });
  });
  it.each([
    ['nothing but spaces', () => Buffer.from('  \n '), 'empty'],
    ['a picture', () => Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe]), 'unreadable'],
    ['a broken PDF', () => Buffer.from('%PDF-1.7 and then nothing'), 'unreadable'],
    ['a broken Word file', () => Buffer.from('PK\x03\x04 and then nothing', 'latin1'), 'unreadable'],
    ['more words than a letter', () => Buffer.from('a'.repeat(101)), 'too-long'],
  ])('is turned away when it is %s', async (_, file, why) => {
    expect(await problem(readUpload(file(), 100))).toBe(why);
  });
  it('is turned away when it has more pages than a letter', async () => {
    const doc = await PDFDocument.create();
    for (let i = 0; i < 11; i++) doc.addPage();
    expect(await problem(readUpload(Buffer.from(await doc.save()), 100))).toBe('too-long');
  });
});

describe('a letter written here', () => {
  const letter = { heading: 'Re: Ada', when: by.when, org: '', contact: [], greeting: 'Hello,', paragraphs: ['#set text(red) *a* $b$'], closing: 'Sincerely,', name: by.name, role: [] };
  it('shows what was typed as it was typed, under the name when there is no organization', async () => {
    const [page] = await pagePictures(await writeLetter(letter, null, marks));
    expect(page.text).toContain('#set text(red) *a* $b$');
    expect(page.text.match(/Grace Hopper/g)!.length).toBeGreaterThanOrEqual(2);
  });
});

describe('what is signed is what was on the page', () => {
  const document: RequestDocument = { kind: 'pdf', name: 'l.pdf', digest: 'zQmOne', pages: [], signedInside: false };
  it.each([
    ['the same file', { file: 'zQmOne' }, document, null],
    ['a file that was changed since', { file: 'zQmTwo' }, document, 'The letter above has changed. Read it, then sign.'],
    ['a file that was taken away', { file: 'zQmOne' }, null, 'The letter above has changed. Read it, then sign.'],
    ['no words', { words: ' ' }, document, 'Write the letter'],
    ['words of their own, beside a file', { words: 'I know her.' }, document, null],
  ])('%s', (_, sent, there, error) => {
    expect(letterProblem(sent, there)?.error ?? null).toBe(error);
  });
});
