import { Response } from 'express';
import AWS from 'aws-sdk';
import crypto from 'crypto';
import multer from 'multer';
import { AuthRequest } from '../../lib/auth';
import { keepClosed } from '../../lib/closedFiles';
import { askedExposure } from '../../lib/exposure';

// Lazy-initialized S3 client (env vars may not be loaded at import time)
let s3: AWS.S3 | null = null;

export function getS3Client(): AWS.S3 {
  if (!s3) {
    // Explicitly create credentials to prevent AWS SDK from using
    // AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY from environment
    const credentials = new AWS.Credentials({
      accessKeyId: process.env.LT_STORAGE_KEY || '',
      secretAccessKey: process.env.LT_STORAGE_SECRET || '',
    });

    s3 = new AWS.S3({
      endpoint: process.env.LT_STORAGE_ENDPOINT || 'https://sfo3.digitaloceanspaces.com',
      credentials,
      region: process.env.LT_STORAGE_REGION || 'sfo3',
      signatureVersion: 'v4',
      s3ForcePathStyle: false,
    });
  }
  return s3;
}

export function getBucketName(): string {
  return process.env.LT_STORAGE_BUCKET || 'linkedtrust-dev';
}

export function getCdnUrl(): string {
  const bucket = getBucketName();
  return process.env.LT_STORAGE_CDN_URL || `https://${bucket}.sfo3.cdn.digitaloceanspaces.com`;
}

const MAX_VIDEO_SIZE = 100 * 1024 * 1024; // 100MB

// Configure multer for memory storage
const storage = multer.memoryStorage();
export const videoUploadMiddleware = multer({
  storage,
  limits: { fileSize: MAX_VIDEO_SIZE },
  fileFilter: (_req, file, cb) => {
    // Browsers lie about the type of a recorded Blob — Chrome sends text/plain,
    // others application/octet-stream — so a video extension counts as well.
    const looksLikeVideo = /\.(webm|mp4|m4v|mov|ogv|avi|mkv)$/i.test(file.originalname || '');
    const genericType = ['application/octet-stream', 'text/plain', 'binary/octet-stream', ''].includes(
      file.mimetype
    );

    if (file.mimetype.startsWith('video/') || (looksLikeVideo && genericType)) {
      cb(null, true);
    } else {
      // Say what was actually sent. A Blob built without a type arrives as
      // application/octet-stream, and the old message gave no way to tell.
      console.error(
        `Video upload rejected: content-type "${file.mimetype}", field "${file.fieldname}", filename "${file.originalname}"`
      );
      cb(new Error(`Only video files are allowed (received content-type: ${file.mimetype})`));
    }
  }
}).single('video');

/**
 * Upload video directly to S3-compatible storage via backend
 * Frontend sends video file, backend uploads to DigitalOcean Spaces
 */
export async function uploadVideo(req: AuthRequest, res: Response): Promise<Response | void> {
  try {
    // Check storage config first
    if (!process.env.LT_STORAGE_KEY || !process.env.LT_STORAGE_SECRET) {
      console.error('Video upload failed: Missing LT_STORAGE_KEY or LT_STORAGE_SECRET');
      return res.status(500).json({ error: 'Video storage not configured' });
    }

    if (!req.file) {
      return res.status(400).json({ error: 'No video file provided' });
    }

    const videoId = crypto.randomBytes(16).toString('hex');
    const timestamp = Date.now();
    const userId = req.user?.id || 'anonymous';

    // Safari records mp4, everything else webm; name the file what it is so a
    // player that goes by extension still gets it right.
    const type = req.file.mimetype || '';
    const ext = type.includes('mp4') ? 'mp4' : type.includes('quicktime') ? 'mov' : 'webm';

    // For a private claim: it never goes to the bucket, which anyone can read.
    const exposure = askedExposure(req.body);
    if (!exposure) return res.status(400).json({ error: 'exposure is PUBLIC or PRIVATE' });
    if (exposure !== 'PUBLIC') return res.json({ success: true, videoUrl: await keepClosed(req.file.buffer, ext), videoId });

    // Create a key that includes user ID for organization
    const key = `videos/${userId}/${timestamp}_${videoId}.${ext}`;

    console.log(`Uploading video: ${key} (${req.file.size} bytes)`);

    // Upload to S3-compatible storage
    await getS3Client().upload({
      Bucket: getBucketName(),
      Key: key,
      Body: req.file.buffer,
      ContentType: req.file.mimetype || 'video/webm',
      ACL: 'public-read',
      // Hash of the file, for the digest of the evidence it becomes on a claim.
      Metadata: { sha256: crypto.createHash('sha256').update(req.file.buffer).digest('hex') },
    }).promise();

    const videoUrl = `${getCdnUrl()}/${key}`;
    console.log(`Video uploaded successfully: ${videoUrl}`);

    res.json({
      success: true,
      videoUrl,
      videoId,
    });
  } catch (error: any) {
    console.error('Error uploading video:', error?.message || error);
    console.error('Error code:', error?.code);

    // Return actual error to frontend for debugging
    const errorMessage = error?.message || 'Unknown error';
    const errorCode = error?.code || 'UNKNOWN';

    res.status(500).json({
      error: errorMessage,
      code: errorCode,
      details: error?.code === 'SignatureDoesNotMatch'
        ? 'Storage credentials mismatch - check LT_STORAGE_KEY and LT_STORAGE_SECRET'
        : undefined
    });
  }
}
