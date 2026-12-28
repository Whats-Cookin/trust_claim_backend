// Videos on a claim: evidence, kept in the Image table beside the claim. The claim row
// and its signature never change when one is added.

import { execFile } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { promisify } from 'util';
import sharp from 'sharp';
import type { Image } from '@prisma/client';
import { prisma } from './prisma';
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

/** Our storage, plus storage this server may read but not write (LT_MEDIA_READ_URLS: a copy of the data keeps its old addresses). */
const isReadableMediaUrl = (url: string): boolean =>
  isOwnMediaUrl(url) || (process.env.LT_MEDIA_READ_URLS || '').split(',').some((base) => under(url, base));

export const isVideo = (image: Pick<Image, 'metadata'>): boolean => (image.metadata as any)?.type === 'video';

/** sha2-256 multihash of the file, as the upload measured it (LinkedClaims digestMultibase: zQm...). */
async function fileDigest(url: string): Promise<string | null> {
  if (!url.startsWith(`${getCdnUrl()}/`)) return null;
  const head = await getS3Client()
    .headObject({ Bucket: getBucketName(), Key: url.slice(getCdnUrl().length + 1) })
    .promise();
  const hex = head.Metadata?.sha256;
  return hex ? 'z' + base58(Buffer.concat([Buffer.from([0x12, 0x20]), Buffer.from(hex, 'hex')])) : null;
}

/** Attach an uploaded video to a claim. */
export async function attachVideo(claimId: number, videoUrl: string, owner: string): Promise<Image> {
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
  videoStill(row).catch(console.error); // ready by the time someone looks
  return row;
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
