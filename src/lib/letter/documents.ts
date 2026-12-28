// Letter files in our storage, and the pictures of their pages, made once and kept on disk.

import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { getBucketName, getCdnUrl, getS3Client } from '../../api/video/upload';
import { keepClosed, readClosed } from '../closedFiles';
import { digestMultibase, isOwnMediaUrl } from '../media';
import { isClosed } from '../shown';
import { FileProblem } from './files';
import * as jobs from './jobs';

/** Letters in a draft can be as long as a letter that is signed here. */
export const MAX_LETTER = 12000;
export const MAX_FILE = 10 * 1024 * 1024;

const PROBLEMS: Record<string, string> = {
  locked: 'That PDF has a password on it. Choose a copy without one.',
  'too-long': 'That file is too long. A letter can have up to 10 pages.',
  empty: 'That file has no words in it.',
  unreadable: 'That file can’t be read. Choose a PDF or a Word file (.docx).',
};
/** What was wrong with a file, for the person who chose it, or null when it was not the file. */
export const problemWith = (error: unknown): string | null => (error instanceof FileProblem ? PROBLEMS[error.message] ?? PROBLEMS.unreadable : null);

export interface PagePicture {
  width: number;
  height: number;
  /** The words on the page, for people who can't see it. */
  text: string;
}
/** What the person who asked put with their request. */
export type RequestDocument = { name: string; digest: string } & (
  | { kind: 'pdf'; pages: PagePicture[]; signedInside: boolean }
  | { kind: 'text'; text: string }
);

type Shown<D> = D extends { kind: 'pdf' } ? Omit<D, 'pages'> & { src: string; pages: (PagePicture & { src: string })[] } : D;
export type ShownDocument = Shown<RequestDocument>;
/** The file with the addresses its pages have for whoever holds the link. */
export function shown(token: string, document: RequestDocument): ShownDocument {
  if (document.kind !== 'pdf') return document;
  const at = `/api/testimonial-requests/${token}/document`;
  const version = document.digest.slice(-12);
  return { ...document, src: `${at}.pdf?v=${version}`, pages: document.pages.map((page, i) => ({ ...page, src: `${at}/${i + 1}.jpg?v=${version}` })) };
}

const CACHE_DIR = path.join(process.cwd(), 'badge-cache', 'letters');
const sha256 = (data: Buffer | string) => crypto.createHash('sha256').update(data).digest();
const cached = (url: string, file: string) => path.join(CACHE_DIR, sha256(url).toString('hex').slice(0, 40), file);
const readCache = <T>(url: string, file: string): T | null => {
  try {
    return JSON.parse(fs.readFileSync(cached(url, file), 'utf8'));
  } catch {
    return null;
  }
};
const writeCache = (url: string, file: string, data: string | Buffer): void => {
  const to = cached(url, file);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.writeFileSync(`${to}.part`, data);
  fs.renameSync(`${to}.part`, to);
};

/** Work on one file is done once, however many people ask for it together. */
const underway = new Map<string, Promise<unknown>>();
function once<T>(key: string, work: () => Promise<T>): Promise<T> {
  const known = underway.get(key) as Promise<T> | undefined;
  if (known) return known;
  const started = work().finally(() => underway.delete(key));
  underway.set(key, started);
  return started;
}

/** Saves a file under an address nobody can guess. The last part of it is the file's name. A closed one has no address on the web. */
export async function store(file: Buffer, folder: string, name: string, contentType: string, closed = false): Promise<{ url: string; digest: string }> {
  const hash = sha256(file);
  if (closed) return { url: await keepClosed(file, contentType === 'application/pdf' ? 'pdf' : 'png'), digest: digestMultibase(hash.toString('hex')) };
  const key = `${folder}/${crypto.randomBytes(16).toString('hex')}/${encodeURIComponent(name)}`;
  await getS3Client()
    .upload({ Bucket: getBucketName(), Key: key, Body: file, ContentType: contentType, ACL: 'public-read', Metadata: { sha256: hash.toString('hex') } })
    .promise();
  return { url: `${getCdnUrl()}/${key}`, digest: digestMultibase(hash.toString('hex')) };
}

export async function fetchFile(url: string): Promise<Buffer> {
  if (isClosed(url)) return readClosed(url);
  if (!isOwnMediaUrl(url)) throw new Error('Not a file of ours');
  const { Body } = await getS3Client().getObject({ Bucket: getBucketName(), Key: url.slice(getCdnUrl().length + 1) }).promise();
  return Body as Buffer;
}

/** The pages of a PDF in our storage. `file` saves fetching it when it is at hand. */
export async function pagesOf(url: string, file?: Buffer): Promise<PagePicture[]> {
  const known = readCache<PagePicture[]>(url, 'pages.json');
  if (known) return known;
  return once(`pages:${url}`, async () => {
    const pictures = await jobs.pagePictures(file ?? (await fetchFile(url)));
    pictures.forEach(({ data }, i) => writeCache(url, `${i + 1}.jpg`, data));
    const pages = pictures.map(({ width, height, text }) => ({ width, height, text }));
    writeCache(url, 'pages.json', JSON.stringify(pages));
    return pages;
  });
}
/** One page as a JPEG on disk, or null when there is no such page. */
export async function pageFile(url: string, page: number): Promise<string | null> {
  const pages = await pagesOf(url);
  return Number.isInteger(page) && page >= 1 && page <= pages.length ? cached(url, `${page}.jpg`) : null;
}

const nameIn = (url: string) => decodeURIComponent(url.slice(url.lastIndexOf('/') + 1));

/** Reads what was uploaded and saves it. Throws a FileProblem when it can't be used. */
export async function keepDocument(file: Buffer, typedName: string): Promise<{ url: string; document: RequestDocument }> {
  const read = await jobs.readUpload(file, MAX_LETTER);
  const name = typedName.replace(/[\p{C}\\/:*?"<>|]+/gu, ' ').trim().slice(-100) || (read.kind === 'pdf' ? 'Letter.pdf' : 'Letter');
  const { url } = await store(file, 'letters/asked', name, read.kind === 'pdf' ? 'application/pdf' : 'application/octet-stream');
  return { url, document: await documentOf(url, file) };
}

export async function documentOf(url: string, file?: Buffer): Promise<RequestDocument> {
  const known = readCache<RequestDocument>(url, 'document.json');
  if (known) return known;
  return once(`document:${url}`, async () => {
    const data = file ?? (await fetchFile(url));
    const read = await jobs.readUpload(data, MAX_LETTER);
    const about = { name: nameIn(url), digest: digestMultibase(sha256(data).toString('hex')) };
    const document: RequestDocument = read.kind === 'pdf'
      ? { ...about, kind: 'pdf', signedInside: read.signedInside, pages: await pagesOf(url, data) }
      : { ...about, kind: 'text', text: read.text };
    writeCache(url, 'document.json', JSON.stringify(document));
    return document;
  });
}
