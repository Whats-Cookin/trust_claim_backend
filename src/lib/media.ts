// Videos and drawn names on a claim: evidence, kept in the Image table beside the claim. The
// claim row and its signature never change when one is added.

import { execFile } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { promisify } from 'util';
import sharp from 'sharp';
import type { Image } from '@prisma/client';
import { filesUri } from './addresses';
import { closedFile, keepClosed, readClosed } from './closedFiles';
import { prisma } from './prisma';
import { isClosed } from './shown';
import { base58 } from './userIdentity';
import { getBucketName, getCdnUrl, getS3Client } from '../api/video/upload';

const run = promisify(execFile);
const CACHE_DIR = path.join(process.cwd(), 'badge-cache');
// ffmpeg reads https from the hosts we name and nothing else.
const FROM_WEB = ['-protocol_whitelist', 'https,tls,tcp', '-rw_timeout', '15000000'];

const under = (url: string, base: string | undefined) => {
  const root = (base || '').trim().replace(/\/+$/, '');
  return !!root && url.startsWith(root + '/') && !/[\s\\]/.test(url);
};

// A video URL is accepted only if it points at our own storage: /api/video/upload
// returns exactly such a URL. Anything else would make the badge renderer fetch
// arbitrary hosts, and /api/images/:id redirect to them.
export const isOwnMediaUrl = (url: string): boolean => under(url, process.env.LT_STORAGE_CDN_URL);

/** Our storage, files this server gives by number, and storage it may read but not write (LT_MEDIA_READ_URLS: a copy of the data keeps its old addresses). */
export const isReadableMediaUrl = (url: string): boolean =>
  isOwnMediaUrl(url) || under(url, filesUri()) || (process.env.LT_MEDIA_READ_URLS || '').split(',').some((base) => under(url, base));

export const isVideo = (image: Pick<Image, 'metadata'>): boolean => (image.metadata as any)?.type === 'video';
/** The signer's name in their own hand. Not a photo: a list of photos and videos leaves it out. */
export const isDrawnName = (image: Pick<Image, 'metadata'>): boolean => (image.metadata as any)?.type === 'drawn-name';
/** A signed letter, as a PDF (lib/letter). */
export const isLetter = (image: Pick<Image, 'metadata'>): boolean => (image.metadata as any)?.type === 'letter';
/** What a list of photos and videos shows. */
/** A document its signer signed here, as it came or as signed (api/documents.ts). */
export const isDocument = (image: Pick<Image, 'metadata'>): boolean => (image.metadata as any)?.type === 'document';
export const isPhotoOrVideo = (image: Pick<Image, 'metadata'>): boolean => !isDrawnName(image) && !isLetter(image) && !isDocument(image);

/** sha2-256 multihash as LinkedClaims writes it (digestMultibase: zQm...). */
export const digestMultibase = (sha256Hex: string): string => 'z' + base58(Buffer.concat([Buffer.from([0x12, 0x20]), Buffer.from(sha256Hex, 'hex')]));

/** Digest of an uploaded file, as the upload measured it. */
async function fileDigest(url: string): Promise<string | null> {
  if (isClosed(url)) return digestMultibase(crypto.createHash('sha256').update(await readClosed(url)).digest('hex'));
  if (!url.startsWith(`${getCdnUrl()}/`)) return null;
  const head = await getS3Client()
    .headObject({ Bucket: getBucketName(), Key: url.slice(getCdnUrl().length + 1) })
    .promise();
  const hex = head.Metadata?.sha256;
  return hex ? digestMultibase(hex) : null;
}

/** Attach an uploaded video to a claim. A closed one (lib/closedFiles.ts) goes on a private claim. */
export async function attachVideo(claimId: number, videoUrl: string, owner: string): Promise<Image> {
  if (isClosed(videoUrl) && !closedFile(videoUrl)) throw new Error('That video is not here');
  // Signature column of older rows: a hash of the URL.
  const signature = crypto.createHash('sha256').update(videoUrl).digest('base64');
  const digest = await fileDigest(videoUrl).catch((error) => {
    console.error(`No digest for ${videoUrl}:`, error?.message || error);
    return null;
  });
  const ext = /\.(mp4|mov)$/.exec(videoUrl)?.[1] ?? 'webm';
  const row = await prisma.image.create({
    data: {
      claimId,
      url: videoUrl,
      digestMultibase: digest ?? `f${signature}`,
      metadata: { type: 'video', contentType: ext === 'mov' ? 'video/quicktime' : `video/${ext}`, filename: `video_${claimId}.${ext}` },
      effectiveDate: new Date(),
      owner,
      signature,
    },
  });
  // Ready by the time someone looks. Pictures are only made of what everyone can see.
  if (!isClosed(videoUrl)) videoStill(row).catch(console.error);
  return row;
}

const INK = '#1b2a57';
const PAD = { width: 600, height: 200 };
const MAX_PATH = 60000;

/**
 * The picture of a name drawn on a 600 by 200 pad, cut to the ink, or null when there is no ink to speak of.
 * It comes as the letters of an SVG path and is drawn here, so nothing but ink can be in it.
 */
export async function inkPicture(path: unknown): Promise<Buffer | null> {
  if (typeof path !== 'string' || path.length > MAX_PATH || !/^M[MLQ0-9. -]+$/.test(path)) return null;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${PAD.width * 2}" height="${PAD.height * 2}" viewBox="0 0 ${PAD.width} ${PAD.height}"><path d="${path}" fill="none" stroke="${INK}" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
  try {
    const drawn = await sharp(Buffer.from(svg)).png().toBuffer();
    if ((await sharp(drawn).stats()).channels[3].max === 0) return null;
    const { data, info } = await sharp(drawn).trim().png().toBuffer({ resolveWithObject: true });
    return info.width >= 60 && info.height >= 20 ? data : null;
  } catch {
    return null; // letters in an order that is no path
  }
}

/** Attach the signer's drawn name to a claim. */
export async function attachDrawnName(claimId: number, picture: Buffer, closed: boolean): Promise<Image> {
  const sha256 = crypto.createHash('sha256').update(picture).digest();
  const key = `images/drawn-names/${claimId}_${crypto.randomBytes(8).toString('hex')}.png`;
  if (!closed) {
    await getS3Client()
      .upload({ Bucket: getBucketName(), Key: key, Body: picture, ContentType: 'image/png', ACL: 'public-read', Metadata: { sha256: sha256.toString('hex') } })
      .promise();
  }
  return prisma.image.create({
    data: {
      claimId,
      url: closed ? await keepClosed(picture, 'png') : `${getCdnUrl()}/${key}`,
      digestMultibase: digestMultibase(sha256.toString('hex')),
      metadata: { type: 'drawn-name', contentType: 'image/png', filename: `drawn_name_${claimId}.png` },
      effectiveDate: new Date(),
      owner: '',
      signature: sha256.toString('base64'),
    },
  });
}

/** One frame of a video in our storage, as a PNG or JPEG buffer, or null. */
export async function grabFrame(videoUrl: string, format: 'png' | 'jpg' = 'png', atSecond = 1): Promise<Buffer | null> {
  if (!isReadableMediaUrl(videoUrl)) return null;
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  const out = path.join(CACHE_DIR, `frame_${crypto.randomBytes(8).toString('hex')}.${format}`);
  try {
    await run('ffmpeg', [...FROM_WEB, '-ss', String(atSecond), '-i', videoUrl, '-frames:v', '1', '-q:v', '3', '-f', 'image2', out, '-y'], { timeout: 30000 });
    return fs.existsSync(out) ? fs.readFileSync(out) : null;
  } catch (error: any) {
    console.error('Could not read a frame:', error?.message?.slice(0, 300));
    return null;
  } finally {
    fs.rmSync(out, { force: true });
  }
}

/** Length in whole seconds. Recorded webm has no length in its header, so the file is read through. */
async function videoSeconds(videoUrl: string): Promise<number | null> {
  try {
    const { stderr } = await run('ffmpeg', [...FROM_WEB, '-i', videoUrl, '-map', '0:v:0', '-c', 'copy', '-f', 'null', '-'], { timeout: 60000 });
    const times = [...stderr.matchAll(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/g)].pop();
    return times ? Math.round(Number(times[1]) * 3600 + Number(times[2]) * 60 + Number(times[3])) : null;
  } catch {
    return null;
  }
}

export interface Still {
  file: string;
  width: number;
  height: number;
  seconds: number | null;
}

const making = new Map<number, Promise<Still | null>>();

/** The still already made for this video, without waiting for one. */
export function knownStill(image: Pick<Image, 'id'>): Still | null {
  try {
    return JSON.parse(fs.readFileSync(path.join(CACHE_DIR, `still_${image.id}.json`), 'utf8'));
  } catch {
    return null;
  }
}

/** A still picture of a video, made once and kept on disk. */
export function videoStill(image: Pick<Image, 'id' | 'url'>): Promise<Still | null> {
  const known = knownStill(image);
  if (known && fs.existsSync(known.file)) return Promise.resolve(known);
  const underway = making.get(image.id);
  if (underway) return underway;
  const work = (async () => {
    // A video shorter than a second still has a first frame.
    const [frame, seconds] = await Promise.all([
      grabFrame(image.url, 'jpg').then((f) => f ?? grabFrame(image.url, 'jpg', 0)),
      videoSeconds(image.url),
    ]);
    if (!frame) return null;
    const { data, info } = await sharp(frame).resize({ width: 1280, height: 1280, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 82 }).toBuffer({ resolveWithObject: true });
    const still: Still = { file: path.join(CACHE_DIR, `still_${image.id}.jpg`), width: info.width, height: info.height, seconds };
    fs.writeFileSync(still.file, data);
    fs.writeFileSync(path.join(CACHE_DIR, `still_${image.id}.json`), JSON.stringify(still));
    return still;
  })().finally(() => making.delete(image.id));
  making.set(image.id, work);
  return work;
}
