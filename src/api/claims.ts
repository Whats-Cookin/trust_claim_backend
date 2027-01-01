import { Request, Response } from 'express';
import type { Claim, Exposure, Image } from '@prisma/client';
import { inside, prisma } from '../lib/prisma';
import { AuthRequest } from '../lib/auth';
import { EntityDetector, isPlaceholderName } from '../services/entityDetector';
import { PipelineTrigger } from '../services/pipelineTrigger';
import { AtprotoPublisher } from '../services/atprotoPublisher';
import { signWitnessedClaim, WitnessVia } from '../lib/claimSigning';
import { serverDid, userIssuerDid, userIssuerAliases } from '../lib/userIdentity';
import { verifiedClientSigner } from '../lib/clientProof';
import { trustScore, isCredibilityClaim, userIdFromIssuer } from '../lib/trustScore';
import { hashInviteToken } from './testimonialRequests';
import { numberIn } from '../lib/addresses';
import { heldClaimIds } from '../lib/claimHolds';
import { askedExposure, databaseFor, filePass, GONE_OUT, greyClaim, isPrivate, ownPrivateClaim, passFor, privateClaimId } from '../lib/exposure';
import { keepClosed } from '../lib/closedFiles';
import { isClosed } from '../lib/shown';
import { attachVideo, isDrawnName, isLetter, isOwnMediaUrl, isPhotoOrVideo } from '../lib/media';
import { Answering, claimUri, holdForAnswer, KEY_HEADER, keyHash, signerUri } from '../lib/requests';
import { getBaseUrl, isValidUri, userIdToUri } from '../lib/validators';
import { findLinkedSubjects } from './identity';
import { getVerifiedClient, getVerifiedClientIssuer } from '../lib/clientAuth';
// File system imports removed - images now stored in database
import crypto from 'crypto';
import AWS from 'aws-sdk';
import { boundedLimit, boundedPage } from '../lib/paging';
import { publicErrorDetail } from '../lib/publicError';

// S3-compatible (Backblaze B2) client for image uploads — mirrors src/api/video/upload.ts
// so images land in the same bucket as videos instead of being inlined into the DB.
let imageS3: AWS.S3 | null = null;
function getImageS3Client(): AWS.S3 {
  if (!imageS3) {
    imageS3 = new AWS.S3({
      endpoint: process.env.LT_STORAGE_ENDPOINT || 'https://sfo3.digitaloceanspaces.com',
      credentials: new AWS.Credentials({
        accessKeyId: process.env.LT_STORAGE_KEY || '',
        secretAccessKey: process.env.LT_STORAGE_SECRET || '',
      }),
      region: process.env.LT_STORAGE_REGION || 'sfo3',
      signatureVersion: 'v4',
      s3ForcePathStyle: false,
    });
  }
  return imageS3;
}
function imageStorageBucket(): string {
  return process.env.LT_STORAGE_BUCKET || 'linkedtrust-dev';
}
function imageStorageCdnUrl(): string {
  return process.env.LT_STORAGE_CDN_URL || `https://${imageStorageBucket()}.sfo3.cdn.digitaloceanspaces.com`;
}
const IMAGE_EXT: Record<string, string> = {
  'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/png': 'png', 'image/gif': 'gif',
  'image/webp': 'webp', 'image/avif': 'avif'
};
// SVG and anything else that a browser can run as a page is not an image here.

/**
 * Format an image/video record for API response.
 * Videos return their actual CDN URL, images use the API endpoint.
 */
function formatMediaRecord(img: any) {
  const isVideo = (img.metadata as any)?.type === 'video';
  // Only its signer gets here with a file of a private claim.
  const closed = isClosed(img.url);
  return {
    id: img.id,
    claimId: img.claimId,
    // Videos: return the stored CDN URL directly
    // Images: use the API endpoint which serves from database
    url: closed ? closedAddress(img) : isVideo ? img.url : `/api/images/${img.id}`,
    type: isVideo ? 'video' : 'image',
    contentType: (img.metadata as any)?.contentType || (isVideo ? 'video/webm' : 'image/jpeg'),
    filename: (img.metadata as any)?.filename || `${isVideo ? 'video' : 'image'}_${img.id}`,
    digestMultibase: img.digestMultibase,
    metadata: img.metadata,
    effectiveDate: img.effectiveDate,
    createdDate: img.createdDate,
    owner: img.owner,
    signature: img.signature
  };
}
/** Where the signer of a private claim reads a file of it. */
const closedAddress = (img: Pick<Image, 'id' | 'claimId'>) => `/api/images/${img.id}?${filePass(img.claimId)}`;
/** The newest drawn name among a claim's evidence, beside its photos and videos. */
function drawnNameOf(media: Image[]): { drawnName?: { url: string; digestMultibase: string | null; effectiveDate: Date } } {
  const drawn = media.filter(isDrawnName).sort((a, b) => a.id - b.id).pop();
  return drawn ? { drawnName: { url: isClosed(drawn.url) ? closedAddress(drawn) : drawn.url, digestMultibase: drawn.digestMultibase, effectiveDate: drawn.effectiveDate } } : {};
}
/** The newest letter among a claim's evidence: the file, and the hash to check it against. */
async function letterOn(media: Image[]): Promise<{ document?: { url: string; contentType: string; digestMultibase: string | null; effectiveDate: Date } }> {
  const row = media.filter(isLetter).sort((a, b) => a.id - b.id).pop();
  if (!row) return {};
  const pass = await passFor(row);
  return { document: { url: `${getBaseUrl()}/api/claims/${row.claimId}/letter.pdf${pass ? `?${pass}` : ''}`, contentType: 'application/pdf', digestMultibase: row.digestMultibase, effectiveDate: row.effectiveDate } };
}
function validateImageData(imageData: any, index: number): { isValid: boolean; error?: string; details?: any } {
  console.log(`Validating image ${index}:`, {
    isObject: typeof imageData === 'object',
    isNull: imageData === null,
    keys: imageData && typeof imageData === 'object' ? Object.keys(imageData) : 'N/A'
  });
  
  if (!imageData || typeof imageData !== 'object') {
    return { 
      isValid: false, 
      error: `Image ${index}: Must be an object. Received: ${typeof imageData}`,
      details: { receivedType: typeof imageData, receivedValue: imageData }
    };
  }
  
  const receivedKeys = Object.keys(imageData);
  const requiredKeys = ['filename', 'contentType', 'base64', 'metadata', 'effectiveDate'];
  const missingKeys = requiredKeys.filter(key => !imageData.hasOwnProperty(key));
  
  // Log received keys for debugging when validation fails
  if (missingKeys.length > 0) {
    console.log(`🚨 Image ${index} validation failed - Missing required keys:`, {
      received: receivedKeys,
      required: requiredKeys,
      missing: missingKeys
    });
    
    return { 
      isValid: false, 
      error: `Image ${index}: Missing required fields: [${missingKeys.join(', ')}]. Required fields: [${requiredKeys.join(', ')}]. Received fields: [${receivedKeys.join(', ')}]`,
      details: {
        received: receivedKeys,
        required: requiredKeys,
        missing: missingKeys,
        expectedSchema: {
          filename: "string",
          contentType: "string (e.g., 'image/jpeg')",
          base64: "string (base64 encoded image data)",
          metadata: "object (additional metadata)",
          effectiveDate: "string (ISO date) or Date object"
        }
      }
    };
  }
  
  // Validate filename
  if (typeof imageData.filename !== 'string' || imageData.filename.trim().length === 0) {
    return { 
      isValid: false, 
      error: `Image ${index}: 'filename' must be a non-empty string. Received: ${typeof imageData.filename}`,
      details: { receivedFilename: imageData.filename }
    };
  }
  
  // Validate contentType
  if (typeof imageData.contentType !== 'string') {
    return { 
      isValid: false, 
      error: `Image ${index}: 'contentType' must be a string. Received: ${typeof imageData.contentType}`,
      details: { receivedContentType: imageData.contentType }
    };
  }
  
  if (!imageData.contentType.startsWith('image/')) {
    return { 
      isValid: false, 
      error: `Image ${index}: 'contentType' must be a valid image MIME type (e.g., image/jpeg, image/png). Received: ${imageData.contentType}`,
      details: { receivedContentType: imageData.contentType }
    };
  }
  
  // Validate base64
  if (typeof imageData.base64 !== 'string') {
    return { 
      isValid: false, 
      error: `Image ${index}: 'base64' field must be a string. Received: ${typeof imageData.base64}`,
      details: { receivedBase64Type: typeof imageData.base64 }
    };
  }
  
  if (imageData.base64.length === 0) {
    return { 
      isValid: false, 
      error: `Image ${index}: 'base64' field cannot be empty`,
      details: { receivedBase64Length: 0 }
    };
  }
  
  // Validate base64 format - allow both data URLs and plain base64
  const base64Pattern = /^data:image\/[a-z]+;base64,|^[A-Za-z0-9+/]*={0,2}$/;
  if (!base64Pattern.test(imageData.base64)) {
    const prefix = imageData.base64.substring(0, 50);
    return { 
      isValid: false, 
      error: `Image ${index}: Invalid base64 format. Expected either data URL (data:image/type;base64,abc123...) or plain base64 (abc123...). Received prefix: "${prefix}..."`,
      details: { receivedPrefix: prefix, receivedLength: imageData.base64.length }
    };
  }
  
  // Check for potentially oversized base64 (>10MB when decoded)
  try {
    const base64Data = imageData.base64.replace(/^data:image\/[a-z]+;base64,/, '');
    const estimatedSize = (base64Data.length * 3) / 4; // Rough estimate of decoded size
    if (estimatedSize > 10 * 1024 * 1024) { // 10MB limit
      return { 
        isValid: false, 
        error: `Image ${index}: Image too large. Estimated size: ${Math.round(estimatedSize / 1024 / 1024)}MB. Maximum allowed: 10MB`,
        details: { estimatedSizeMB: Math.round(estimatedSize / 1024 / 1024) }
      };
    }
  } catch (e) {
    return { 
      isValid: false, 
      error: `Image ${index}: Error processing base64 data: ${e instanceof Error ? e.message : String(e)}`,
      details: { processingError: e instanceof Error ? e.message : String(e) }
    };
  }
  
  // Validate metadata - check for unexpected nested structures
  if (typeof imageData.metadata !== 'object' || imageData.metadata === null) {
    return { 
      isValid: false, 
      error: `Image ${index}: 'metadata' field must be an object. Received: ${typeof imageData.metadata}`,
      details: { receivedMetadata: imageData.metadata }
    };
  }
  
  // Check for nested metadata (common mistake)
  if (imageData.metadata.hasOwnProperty('metadata')) {
    return { 
      isValid: false, 
      error: `Image ${index}: 'metadata' should not contain another 'metadata' field. Unexpected nested structure detected.`,
      details: { 
        metadataKeys: Object.keys(imageData.metadata),
        nestedMetadata: imageData.metadata.metadata 
      }
    };
  }
  
  // Check for other unexpected nested structures in metadata
  const metadataKeys = Object.keys(imageData.metadata);
  const suspiciousNesting = metadataKeys.filter(key => 
    typeof imageData.metadata[key] === 'object' && 
    imageData.metadata[key] !== null &&
    (key === 'filename' || key === 'contentType' || key === 'base64' || key === 'effectiveDate')
  );
  
  if (suspiciousNesting.length > 0) {
    return { 
      isValid: false, 
      error: `Image ${index}: metadata contains unexpected nested structures for fields: [${suspiciousNesting.join(', ')}]. These should be top-level fields, not nested in metadata.`,
      details: { 
        suspiciousNesting,
        metadataStructure: imageData.metadata
      }
    };
  }
  
  // Validate effectiveDate
  if (imageData.effectiveDate) {
    const dateValue = new Date(imageData.effectiveDate);
    if (isNaN(dateValue.getTime())) {
      return { 
        isValid: false, 
        error: `Image ${index}: 'effectiveDate' must be a valid date. Received: ${imageData.effectiveDate}`,
        details: { receivedEffectiveDate: imageData.effectiveDate }
      };
    }
  }
  
  console.log(`Image ${index} validation passed`);
  return { isValid: true };
}

function validateRequestBody(body: any): { isValid: boolean; errors: string[]; validationDetails: any[] } {
  const errors: string[] = [];
  const validationDetails: any[] = [];
  
  // Required fields
  if (!body.subject || typeof body.subject !== 'string') {
    errors.push('Subject is required and must be a string');
    validationDetails.push({
      field: 'subject',
      issue: 'missing_or_invalid_type',
      received: { type: typeof body.subject, value: body.subject },
      expected: 'string'
    });
  } else if (!isValidUri(body.subject)) {
    errors.push('Subject must be a valid URI (e.g., https://example.com/resource, urn:uuid:123)');
    validationDetails.push({
      field: 'subject',
      issue: 'invalid_uri_format',
      received: body.subject,
      expected: 'valid URI with scheme (http://, https://, urn:, did:, etc.)'
    });
  }
  
  if (!body.claim || typeof body.claim !== 'string') {
    errors.push('Claim is required and must be a string');
    validationDetails.push({
      field: 'claim',
      issue: 'missing_or_invalid_type',
      received: { type: typeof body.claim, value: body.claim },
      expected: 'string'
    });
  }
  
  // Optional string fields validation
  const optionalStringFields = ['statement', 'aspect', 'unit'];
  optionalStringFields.forEach(field => {
    if (body[field] !== undefined && body[field] !== null && typeof body[field] !== 'string') {
      errors.push(`${field} must be a string if provided`);
      validationDetails.push({
        field,
        issue: 'invalid_type',
        received: { type: typeof body[field], value: body[field] },
        expected: 'string'
      });
    }
  });
  
  // Validate issuerId field as URI if provided (DIDs are valid URIs)
  if (body.issuerId !== undefined && body.issuerId !== null) {
    if (typeof body.issuerId !== 'string') {
      errors.push('issuerId must be a string if provided');
      validationDetails.push({
        field: 'issuerId',
        issue: 'invalid_type',
        received: { type: typeof body.issuerId, value: body.issuerId },
        expected: 'string'
      });
    } else if (!isValidUri(body.issuerId)) {
      errors.push('issuerId must be a valid URI if provided (e.g., https://example.com/user/123, did:example:123)');
      validationDetails.push({
        field: 'issuerId',
        issue: 'invalid_uri_format',
        received: body.issuerId,
        expected: 'valid URI with scheme (http://, https://, did:, etc.)'
      });
    }
  }
  
  // Validate object field as URI if provided
  if (body.object !== undefined && body.object !== null) {
    if (typeof body.object !== 'string') {
      errors.push('object must be a string if provided');
      validationDetails.push({
        field: 'object',
        issue: 'invalid_type',
        received: { type: typeof body.object, value: body.object },
        expected: 'string'
      });
    } else if (!isValidUri(body.object)) {
      errors.push('object must be a valid URI if provided (e.g., https://example.com/resource, urn:uuid:123)');
      validationDetails.push({
        field: 'object',
        issue: 'invalid_uri_format',
        received: body.object,
        expected: 'valid URI with scheme (http://, https://, urn:, did:, etc.)'
      });
    }
  }
  
  // Validate sourceURI field as URI if provided
  if (body.sourceURI !== undefined && body.sourceURI !== null) {
    if (typeof body.sourceURI !== 'string') {
      errors.push('sourceURI must be a string if provided');
      validationDetails.push({
        field: 'sourceURI',
        issue: 'invalid_type',
        received: { type: typeof body.sourceURI, value: body.sourceURI },
        expected: 'string'
      });
    } else if (!isValidUri(body.sourceURI)) {
      errors.push('sourceURI must be a valid URI if provided (e.g., https://example.com/resource, urn:uuid:123)');
      validationDetails.push({
        field: 'sourceURI',
        issue: 'invalid_uri_format',
        received: body.sourceURI,
        expected: 'valid URI with scheme (http://, https://, urn:, did:, etc.)'
      });
    }
  }
  
  // Enum validation
  if (body.howKnown && !['FIRST_HAND', 'SECOND_HAND', 'WEB_DOCUMENT', 'VERIFIED_LOGIN', 'BLOCKCHAIN', 'SIGNED_DOCUMENT', 'PHYSICAL_DOCUMENT', 'INTEGRATION', 'RESEARCH', 'OPINION', 'OTHER'].includes(body.howKnown)) {
    errors.push('howKnown must be a valid enum value');
    validationDetails.push({
      field: 'howKnown',
      issue: 'invalid_enum_value',
      received: body.howKnown,
      expected: ['FIRST_HAND', 'SECOND_HAND', 'WEB_DOCUMENT', 'VERIFIED_LOGIN', 'BLOCKCHAIN', 'SIGNED_DOCUMENT', 'PHYSICAL_DOCUMENT', 'INTEGRATION', 'RESEARCH', 'OPINION', 'OTHER']
    });
  }
  
  if (body.issuerIdType && !['DID', 'ETH', 'PUBKEY', 'URL'].includes(body.issuerIdType)) {
    errors.push('issuerIdType must be a valid enum value');
    validationDetails.push({
      field: 'issuerIdType',
      issue: 'invalid_enum_value',
      received: body.issuerIdType,
      expected: ['DID', 'ETH', 'PUBKEY', 'URL']
    });
  }
  
  // Number fields validation
  if (body.confidence !== undefined && body.confidence !== null) {
    const conf = Number(body.confidence);
    if (isNaN(conf) || conf < 0 || conf > 1) {
      errors.push('confidence must be a number between 0 and 1');
      validationDetails.push({
        field: 'confidence',
        issue: 'invalid_range',
        received: body.confidence,
        expected: 'number between 0 and 1'
      });
    }
  }
  
  if (body.stars !== undefined && body.stars !== null) {
    const stars = Number(body.stars);
    if (isNaN(stars) || !Number.isInteger(stars) || stars < 0 || stars > 5) {
      errors.push('stars must be an integer between 0 and 5');
      validationDetails.push({
        field: 'stars',
        issue: 'invalid_range',
        received: body.stars,
        expected: 'integer between 0 and 5'
      });
    }
  }
  
  if (body.score !== undefined && body.score !== null) {
    const score = Number(body.score);
    if (isNaN(score) || score < -1 || score > 1) {
      errors.push('score must be a number between -1 and 1');
      validationDetails.push({
        field: 'score',
        issue: 'invalid_range',
        received: body.score,
        expected: 'number between -1 and 1'
      });
    }
  }
  
  if (body.amt !== undefined && body.amt !== null) {
    const amt = Number(body.amt);
    if (isNaN(amt)) {
      errors.push('amt must be a valid number');
      validationDetails.push({
        field: 'amt',
        issue: 'invalid_type',
        received: body.amt,
        expected: 'valid number'
      });
    }
  }
  
  // Images validation with enhanced logging
  if (body.images !== undefined && body.images !== null) {
    if (!Array.isArray(body.images)) {
      errors.push('images must be an array if provided');
      validationDetails.push({
        field: 'images',
        issue: 'invalid_type',
        received: { type: typeof body.images, value: body.images },
        expected: 'array'
      });
    } else {
      // Log first image keys for debugging
      if (body.images.length > 0) {
        console.log(`🔍 Validating ${body.images.length} images. First image keys:`, 
          body.images[0] && typeof body.images[0] === 'object' ? Object.keys(body.images[0]) : 'N/A');
      }
      
      body.images.forEach((img: any, index: number) => {
        const validation = validateImageData(img, index);
        if (!validation.isValid) {
          errors.push(validation.error!);
          validationDetails.push({
            field: `images[${index}]`,
            issue: 'validation_failed',
            error: validation.error,
            details: validation.details,
            received: img && typeof img === 'object' ? {
              keys: Object.keys(img),
              types: Object.keys(img).reduce((acc: any, key) => {
                acc[key] = typeof img[key];
                return acc;
              }, {})
            } : img
          });
        }
      });
    }
  }
  
  return { isValid: errors.length === 0, errors, validationDetails };
}


// Credentials must not reach the log file. A client's secret arrives on every
// server-to-server claim post, and the log is world-readable and unrotated.
const SECRET_HEADERS = ['x-lt-client-secret', 'x-lt-internal-key', 'authorization', 'cookie', 'x-api-key', KEY_HEADER];
function redactSecrets(headers: Record<string, any>): Record<string, any> {
  const out: Record<string, any> = { ...headers };
  for (const h of SECRET_HEADERS) {
    if (out[h]) out[h] = '[redacted]';
  }
  return out;
}

// Simple claim creation
export async function createClaim(req: AuthRequest, res: Response): Promise<Response | void> {
  // How much of it everyone sees (lib/exposure.ts). What a signer adds to a claim, or puts right on it, is as the claim is.
  const asked = req.answering?.exposure ?? askedExposure(req.body);
  if (!asked) {
    return res.status(400).json({ success: false, error: 'exposure is PUBLIC or PRIVATE' });
  }
  let exposure: Exposure = asked;
  // The log says nothing of what is in a private claim, or in what takes the place of a claim that can be one.
  const inLog = exposure === 'PUBLIC' && !req.body?.replaceClaimId ? console.log : () => undefined;
  console.log('=== POST /api/claims - Request received ===');
  console.log('Request headers:', JSON.stringify(redactSecrets(req.headers), null, 2));
  console.log('Request body summary:', {
    hasBody: !!req.body,
    bodyKeys: req.body ? Object.keys(req.body) : [],
    hasImages: !!req.body?.images,
    imagesType: typeof req.body?.images,
    imagesLength: Array.isArray(req.body?.images) ? req.body.images.length : 'N/A',
    bodySize: JSON.stringify(req.body).length
  });
  
  // Enhanced image logging
  if (req.body?.images && exposure === 'PUBLIC') {
    console.log('=== IMAGES PAYLOAD ANALYSIS ===');
    console.log('Images array length:', req.body.images.length);
    req.body.images.forEach((img: any, index: number) => {
      console.log(`Image ${index + 1}:`, {
        type: typeof img,
        keys: img && typeof img === 'object' ? Object.keys(img) : 'N/A',
        filename: img?.filename,
        contentType: img?.contentType,
        hasBase64: !!img?.base64,
        base64Type: typeof img?.base64,
        base64Length: img?.base64 ? img.base64.length : 0,
        base64Prefix: img?.base64 ? img.base64.substring(0, 50) + '...' : 'N/A',
        hasMetadata: !!img?.metadata,
        metadata: img?.metadata,
        effectiveDate: img?.effectiveDate
      });
    });
    console.log('================================');
  }
  
  console.log('User context:', req.user ? { id: req.user.id, via: req.user.via } : null);
  console.log('============================================');

  try {
    // Validate request body
    const validation = validateRequestBody(req.body);
    if (!validation.isValid) {
      console.error('=== VALIDATION ERRORS ===');
      console.error('Validation errors:', validation.errors);
      inLog('Validation details:', JSON.stringify(validation.validationDetails, null, 2));
      inLog('Request body structure:', JSON.stringify(req.body, (key, value) => {
        // Truncate base64 data for logging
        if (key === 'base64' && typeof value === 'string' && value.length > 100) {
          return value.substring(0, 100) + `... (truncated, total length: ${value.length})`;
        }
        return value;
      }, 2));
      console.error('🚨 VALIDATION FAILED - FRONTEND DEBUG INFO:');
      console.error('❌ Validation Errors:', validation.errors);
      console.error('📊 Request Summary:', {
        hasImages: !!req.body.images,
        imageCount: req.body.images ? req.body.images.length : 0,
        bodyKeys: Object.keys(req.body),
        firstImageKeys: req.body.images && req.body.images[0] ? Object.keys(req.body.images[0]) : []
      });
      
      // Log detailed image information for debugging
      if (req.body.images && Array.isArray(req.body.images)) {
        console.error('🖼️ Images[0] DEBUG INFO:');
        if (req.body.images[0]) {
          console.error('   - Received keys:', Object.keys(req.body.images[0]));
          console.error('   - Required keys:', ['filename', 'contentType', 'base64', 'metadata', 'effectiveDate']);
          console.error('   - Missing keys:', ['filename', 'contentType', 'base64', 'metadata', 'effectiveDate'].filter(key => !req.body.images[0].hasOwnProperty(key)));
        } else {
          console.error('   - First image is null/undefined');
        }
      }
      
      console.error('🔍 Most Common Issues:');
      console.error('   1. Missing required image fields: filename, contentType, base64, metadata, effectiveDate');
      console.error('   2. Using old field names like "type" instead of "contentType"');
      console.error('   3. Nested structures in metadata (e.g., metadata.metadata)');
      console.error('   4. Invalid base64 format');
      console.error('✅ Expected Format: { filename: "image.jpg", contentType: "image/jpeg", base64: "data:image/jpeg;base64,abc123...", metadata: {...}, effectiveDate: "2024-01-01T00:00:00Z" }');
      console.error('=========================');
      return res.status(400).json({
        error: `Validation failed: ${validation.errors.join('; ')}`,
        details: validation.errors,
        validationDetails: validation.validationDetails,
        received: {
          ...req.body,
          images: req.body.images ? req.body.images.map((img: any, index: number) => ({
            index,
            type: typeof img,
            keys: img && typeof img === 'object' ? Object.keys(img) : 'N/A',
            hasRequiredFields: img && typeof img === 'object' ? {
              filename: !!img.filename,
              contentType: !!img.contentType,
              base64: !!img.base64,
              metadata: !!img.metadata,
              effectiveDate: !!img.effectiveDate
            } : false
          })) : undefined
        },
        // Add a debug section for easier frontend debugging
        debug: {
          validationErrors: validation.errors,
          validationDetails: validation.validationDetails,
          hasImages: !!req.body.images,
          imageCount: req.body.images ? req.body.images.length : 0,
          firstImageKeys: req.body.images && req.body.images[0] ? Object.keys(req.body.images[0]) : [],
          frontendHelp: {
            expectedImageSchema: {
              filename: "string (required) - Name of the image file",
              contentType: "string (required) - MIME type like 'image/jpeg' or 'image/png'",
              base64: "string (required) - Base64 encoded image data",
              metadata: "object (required) - Additional metadata, can be empty {}",
              effectiveDate: "string (required) - ISO date string or Date object"
            },
            commonMistakes: [
              "Using 'type' instead of 'contentType'",
              "Missing required fields",
              "Nesting required fields inside metadata",
              "Invalid base64 format"
            ]
          }
        }
      });
    }

    const {
      name,
      subjectName,
      subject,
      claim,
      object,
      sourceURI,
      howKnown,
      confidence,
      statement,
      aspect,
      stars,
      score,
      amt,
      unit,
      proof: clientProof,
      issuerId: clientIssuerId,
      issuerIdType: clientIssuerIdType,
      author, // Display name of whoever wrote it, when there is no account behind it
      images, // Add images field
      videoUrl, // Video testimonial URL (uploaded separately via /api/video/upload)
      subjectEntityType, // Optional hint for subject entity type (PERSON/ORGANIZATION)
      replace, // If true, delete existing duplicate and create new (claims are immutable)
      replaceClaimId, // Explicit id of the claim to delete+replace (preferred over `replace`)
      effectiveDate, // When the event being claimed actually occurred (client-supplied)
      exposure: _exposure, // Read above
      ...otherFields // Capture any other fields for debugging
    } = req.body;
    
    // Log if there are unexpected fields being sent
    if (Object.keys(otherFields).length > 0) {
      console.log('⚠️ Unexpected fields received (will be ignored):', Object.keys(otherFields));
    }
    
    // Only a session names a user. A body `issuerId` names nobody until a
    // signature proves it (see the client proof check below).
    const userId = req.user?.id;
    console.log('Processing claim for userId:', userId);

    // Convert user ID to proper URI format
    const userIdUri = userIdToUri(userId);
    if (userId && !userIdUri) {
      console.warn('userId is not a valid URI and cannot be converted:', userId);
    }

    // Issuer attribution, from what the request proved:
    //   1. a signed-in user -> their DID (Bluesky did:plc, wallet did:ethr, or a
    //      custodial did:web we create for them)
    //   2. a verified API-key client (e.g. workers.vc), when nobody is signed in
    //   3. a wallet signature over this exact claim (checked further down)
    //   otherwise no issuer: the claim is anonymous, and says so.
    const signedInId = userId ? Number(userId) : null;
    const userDid = signedInId ? await userIssuerDid(signedInId) : null;
    const verifiedClient = await getVerifiedClient(req);
    const verifiedClientIssuer = verifiedClient?.issuerUri ?? null;
    const attributionClientIssuer = signedInId ? null : verifiedClientIssuer;
    const resolvedIssuerId = req.answering?.sawEmailCode || req.asServer ? serverDid() : userDid || attributionClientIssuer || null;
    const resolvedIssuerIdType: 'DID' | 'URL' = resolvedIssuerId && resolvedIssuerId.startsWith('did:') ? 'DID' : 'URL';
    if (attributionClientIssuer) {
      console.log('Attributing claim to verified client issuer:', attributionClientIssuer);
    }

    if (!subject || !claim) {
      return res.status(400).json({ error: "Subject and claim are required" });
    }
    // Only the signer of an answer speaks from its signer's address, by the routes for answers. Refused for any
    // number: were it saved, or not, by whether the same is there, it would tell what a private answer says.
    if (!req.answering && typeof sourceURI === 'string' && sourceURI === signerUri(numberIn(sourceURI))) {
      return res.status(403).json({ success: false, error: 'sourceURI is the signer of another claim', code: 'NOT_THE_SIGNER' });
    }

    // How the issuer proved who they are, as the server saw it.
    const LOGIN_VIAS: WitnessVia[] = ['google-oauth', 'github-oauth', 'linkedin-oauth', 'bluesky-oauth', 'password', 'ethereum-signature'];
    const via: WitnessVia = req.asServer ? 'server-key' : req.answering?.sawEmailCode ? 'email-code' : signedInId
      ? (LOGIN_VIAS.includes(req.user?.via as WitnessVia) ? (req.user!.via as WitnessVia) : 'none')
      : attributionClientIssuer ? 'client-key' : 'none';

    // An answer on a request link whose signer gave no identity is said by "the signer of
    // this claim": an address of ours that names nobody. It is part of what gets signed,
    // so the claim's id is taken first.
    const answering = req.answering;
    // An answer its signer corrects keeps its id, and with it its address.
    const corrects = answering?.corrects ?? null;
    const answerId = answering && !answering.addsTo ? corrects?.id ?? answering.claimId ?? (await nextClaimId(exposure)) : null;
    const anonymousSigner = answerId && !signedInId ? signerUri(answerId) : null;

    // Prepare claim data
    const claimData = {
      subject,
      claim,
      object: object || null,
      sourceURI: sourceURI || userIdUri || anonymousSigner,
      // VERIFIED_LOGIN means the server saw a sign-in prove the account; a caller
      // can't assert that about itself, so here it is recorded as first-hand.
      howKnown: answering?.sawSignIn ? 'VERIFIED_LOGIN' : howKnown === 'VERIFIED_LOGIN' ? 'FIRST_HAND' : (howKnown || 'FIRST_HAND'),
      // Nobody asks the signer of an answer how sure they are, so it says nothing about that.
      confidence: confidence != null ? Number(confidence) : answering ? null : 1.0,
      statement: statement || null,
      // A name typed by someone with no account. It says who is speaking; it
      // proves nothing, and it is never used for attribution or authorisation.
      author: typeof author === 'string' && author.trim() ? author.trim().slice(0, 120) : null,
      aspect: aspect || null,
      stars: stars !== undefined ? Number(stars) : null,
      score: score !== undefined ? Number(score) : null,
      amt: amt !== undefined ? Number(amt) : null,
      unit: unit || null,
      issuerId: resolvedIssuerId,
      issuerIdType: resolvedIssuerIdType as 'DID' | 'URL',
      effectiveDate: (() => {
        if (!effectiveDate) return new Date();
        const d = new Date(effectiveDate);
        return isNaN(d.getTime()) ? new Date() : d;
      })()
    };
    
    inLog('Prepared claim data:', JSON.stringify(claimData, null, 2));

    // ---- Replace / duplicate handling ---------------------------------------
    // "Same signer" is enforced against the VERIFIED issuer ONLY — the logged-in
    // user or a valid API-key client — never the self-asserted body issuerId. A
    // self-asserted, unauthenticated issuerId can never delete anyone's claim.
    // Every identity the caller CRYPTOGRAPHICALLY PROVED this request: a valid session
    // and/or a valid client secret. Replace/delete accepts any of them, so an app acting
    // on behalf of a signed-in user can still amend what that app itself issued.
    const verifiedIssuers = [
      ...(signedInId ? await userIssuerAliases(signedInId) : []),
      verifiedClientIssuer
    ].filter((v): v is string => Boolean(v));

    // A wallet signature sent with an anonymous claim makes the signer the issuer,
    // but only if it verifies over exactly the fields that were signed.
    let keptClientProof: string | null = null;
    if (!resolvedIssuerId && clientProof) {
      const signedFields = { subject, claim, object, statement, effectiveDate, sourceURI, howKnown, confidence, aspect, stars, score, amt, unit };
      const signer = verifiedClientSigner(signedFields, clientProof);
      if (signer) {
        claimData.issuerId = signer;
        claimData.issuerIdType = 'DID';
        keptClientProof = typeof clientProof === 'string' ? clientProof : JSON.stringify(clientProof);
        verifiedIssuers.push(signer);
      } else {
        console.warn('Discarding a client proof that does not verify; issuer claimed:', String(clientIssuerId || '').slice(0, 100));
      }
    }

    // ---- Trust gate ------------------------------------------------------------
    //  - signed in: arbitrary claims need a trust score at the threshold; below it,
    //    only claims linking accounts to yourself (how a new person builds trust).
    //  - partner client key with nobody signed in: accepted, but held out of public
    //    listings until the partner (or a trusted person) validates it.
    //  - anonymous: only a reply to an invite or to a trusted person's request.
    let holdReason: string | null = null;
    let signerIsTrusted = false;
    if (req.asServer) {
      // Nothing to weigh: the route it came by is for this server alone.
    } else if (signedInId) {
      const trust = await trustScore(signedInId);
      const aliases = await userIssuerAliases(signedInId);
      signerIsTrusted = trust.canWrite;
      // Correcting changes the words, not who can see them.
      const answer = trust.canWrite && !corrects ? null : answering ?? (await answerAllowed(req.body, subject));
      if (answer) holdReason = answer.hold;
      if (!trust.canWrite && !isCredibilityClaim(claim, subject, object, aliases) && !answer) {
        return res.status(403).json({
          success: false,
          code: 'TRUST_TOO_LOW',
          error: 'Your account does not have enough trust to post this yet.',
          message: 'Your account does not have enough trust to post this yet.',
          score: trust.score,
          threshold: trust.threshold,
          next: trust.next,
        });
      }
    } else if (attributionClientIssuer) {
      if (claim !== 'VALIDATES') holdReason = 'partner-unvalidated';
    } else {
      const answer = answering ?? (await answerAllowed(req.body, subject));
      if (!answer) {
        return res.status(403).json({
          success: false,
          code: 'SIGN_IN_REQUIRED',
          error: 'Sign in to post this.',
          message: 'Sign in to post this.',
        });
      }
      holdReason = answer.hold ?? (keptClientProof ? 'wallet-signed-anonymous' : null);
    }

    let replacedClaimId: number | null = null;
    // On replace, the old claim's media rows are re-pointed to the new claim.
    // Carry-forward is decided PER KIND, not all-or-nothing: a replace that adds
    // only a video keeps the person's photo, and one that changes only the photo
    // keeps their video. Whatever the new post brings supersedes that kind alone.
    // Media is NEVER deleted.
    let carryMediaFromClaimId: number | null = null;

    // Accept boolean true or common truthy string/number forms ("true", "1", 1) —
    // clients often send replace as a string, which must still trigger delete+replace.
    const wantsReplace = replace === true || replace === 1 || replace === '1' ||
      (typeof replace === 'string' && replace.toLowerCase() === 'true');

    // Does the new post carry its own media, per kind?
    const hasNewImages = Array.isArray(images) && images.length > 0;
    const hasNewVideo = typeof videoUrl === 'string' && videoUrl.trim().length > 0;

    // The signer's own private claim of the same words, when there is one.
    let saidInPrivate: Awaited<ReturnType<typeof ownPrivateClaim>> = null;
    // Determine the claim to replace (delete + recreate), if any.
    let replaceTarget: { id: number; issuerId: string | null; exposure?: Exposure } | null = corrects;

    // Preferred path: client names the exact claim id to replace — no guessing.
    if (replaceClaimId !== undefined && replaceClaimId !== null && replaceClaimId !== '') {
      const targetId = Number(replaceClaimId);
      if (!Number.isInteger(targetId)) {
        return res.status(400).json({ success: false, error: 'replaceClaimId must be an integer' });
      }
      const theirs = await databaseFor(req, targetId);
      const found = await theirs.claim.findUnique({
        where: { id: targetId },
        select: { id: true, issuerId: true, exposure: true }
      });
      if (!found) {
        return res.status(404).json({ success: false, error: 'replaceClaimId not found', code: 'REPLACE_TARGET_NOT_FOUND' });
      }
      replaceTarget = found;
    }

    // Exact-duplicate detection (subject + issuerId + claim + sourceURI + statement).
    // Legacy: replace:true with no explicit id deletes this exact duplicate; the
    // key is unique, so this is unambiguous. Without replace -> 409.
    // What a signer adds can differ in its object alone; prepareAddition looks for repeats.
    // Two letters can differ in their file alone.
    // The one that is there says what this one does, so it is named whatever it is about.
    if (!replaceTarget && !answering?.addsTo && !answering?.evidence && !req.prepared) {
      const exactDuplicate = await inside.claim.findFirst({
        where: {
          subject: claimData.subject,
          issuerId: claimData.issuerId,
          claim: claimData.claim,
          sourceURI: claimData.sourceURI,
          statement: claimData.statement
        },
        select: { id: true, issuerId: true, createdAt: true, subject: true, claim: true }
      });
      saidInPrivate = exactDuplicate ? null : await ownPrivateClaim(verifiedIssuers, claimData);
      const existing = exactDuplicate ?? saidInPrivate;
      if (existing) {
        if (wantsReplace) {
          replaceTarget = { id: existing.id, issuerId: existing.issuerId };
        } else {
          return res.status(409).json({
            success: false,
            error: 'Duplicate claim exists',
            code: 'DUPLICATE_CLAIM',
            existingClaim: {
              id: existing.id,
              createdAt: existing.createdAt,
              subject: existing.subject,
              claim: existing.claim,
              issuerId: existing.issuerId,
              ...(saidInPrivate && { exposure: saidInPrivate.exposure })
            },
            hint: saidInPrivate
              ? `You said this in a private claim. Re-POST with replace: true to delete that one and say it with exposure ${exposure}.`
              : 'Re-POST with replaceClaimId set to this id (or replace: true) to delete the existing claim and create a new one. Claims are immutable.',
            duplicateKey: {
              subject: claimData.subject,
              issuerId: claimData.issuerId,
              claim: claimData.claim,
              sourceURI: claimData.sourceURI,
              statement: claimData.statement ? claimData.statement.substring(0, 100) + (claimData.statement.length > 100 ? '...' : '') : null
            }
          });
        }
      }
    }

    // Auth gate: only the SAME VERIFIED issuer may delete/replace a claim. The signer of an
    // answer proved it with their key (requestViews prepareCorrection), and its media stays at its id.
    if (replaceTarget && !corrects) {
      if (!replaceTarget.issuerId || !verifiedIssuers.includes(replaceTarget.issuerId)) {
        return res.status(403).json({
          success: false,
          error: 'Not authorized to replace this claim',
          code: 'REPLACE_FORBIDDEN',
          hint: 'Replace requires a verified issuer (logged-in user or API key) matching the one that created the claim.'
        });
      }
      // New media supersedes its OWN kind only; every other kind carries
      // forward. Media is NEVER deleted either way.
      if (!hasNewImages || !hasNewVideo) carryMediaFromClaimId = replaceTarget.id;
    }
    // A public claim is on other networks by now, so what takes its place is public too. A private one that is
    // edited stays private. One that is said again, in the same words, is as it is said now.
    if (isPrivate(replaceTarget)) {
      exposure = replaceTarget!.exposure!;
    } else if (replaceTarget && !saidInPrivate && exposure !== 'PUBLIC') {
      return res.status(409).json({ success: false, error: GONE_OUT, code: 'ALREADY_PUBLIC' });
    }

    const hidden = exposure !== 'PUBLIC';
    if (hidden && !claimData.issuerId && !answering) {
      return res.status(400).json({ success: false, error: 'Only its signer can read a private claim, so it needs one: sign in first.', code: 'SIGNER_REQUIRED' });
    }
    if (hasNewVideo && isClosed(videoUrl.trim()) !== hidden) {
      return res.status(400).json({ success: false, error: `Upload the video with exposure ${exposure}, like the claim it is for.`, code: 'VIDEO_EXPOSURE' });
    }

    const evidence = answering?.evidence ?? req.prepared?.evidence;
    // A verified wallet proof is kept as is; everything else is signed as witnessed.
    let proof: string | null = keptClientProof;
    if (!proof) {
      try {
        proof = await signWitnessedClaim(
          claimData,
          {
            actor: req.asServer ? serverDid() : (!answering?.sawEmailCode && userDid) || (attributionClientIssuer && verifiedClient ? `client:${verifiedClient.clientId}` : 'anonymous'),
            via: keptClientProof ? 'ethereum-signature' : via,
            ...(answering?.addsTo && !answering.vouches && { signerOf: claimUri(answering.addsTo) }),
            ...(answering?.unsignedBy ? { unsignedBy: answering.unsignedBy } : answering && claimData.author && { typedName: claimData.author }),
            ...(evidence && { evidence: evidence.map((file) => file.digestMultibase!) }),
            ...(corrects?.proof && { corrects: JSON.parse(corrects.proof).created }),
            ...(hidden && { exposure }),
          },
          answering?.sawEmailCode ? undefined : signedInId ?? undefined
        );
      } catch (error) {
        console.error("Warning: Failed to sign claim:", error);
        // The page tells the person it is signed, so an unsigned one is not saved.
        if (answering) return res.status(500).json({ success: false, error: 'Could not sign this. Nothing was saved, please try again.' });
      }
    }

    // Create claim with proof. When replacing, the delete of the old claim + edges,
    // the new claim create, and the media re-point are COUPLED in one transaction
    // so we NEVER end up with the old claim gone and no replacement. Media rows are
    // never deleted — on carry they are re-pointed; otherwise left in place (unlinked).
    console.log('Creating claim in database...');
    let newClaim;
    const claimId = answerId ?? req.prepared?.claimId ?? (hidden ? await privateClaimId() : null);
    const filesOf = hidden && carryMediaFromClaimId ? await databaseFor(req, carryMediaFromClaimId) : null;
    try {
      newClaim = await prisma.$transaction(async (tx) => {
        // Same address, same subject, same signer: a corrected claim keeps its place in the graph.
        const edges = corrects ? await tx.edge.findMany({ where: { claimId: corrects.id } }) : [];
        if (replaceTarget) {
          const deletedEdges = await tx.edge.deleteMany({ where: { claimId: replaceTarget.id } });
          console.log(`Deleted ${deletedEdges.count} edges for claim ${replaceTarget.id}`);
          await tx.claim.delete({ where: { id: replaceTarget.id } });
          replacedClaimId = replaceTarget.id;
          console.log(`Deleted claim ${replaceTarget.id} (media preserved, never deleted)`);
        }

        const created = await tx.claim.create({ data: { ...claimData, proof, ...(claimId && { id: claimId }), ...(hidden && { exposure }) } });
        if (holdReason) {
          await tx.$executeRaw`
            INSERT INTO claim_holds (claim_id, reason, client_id) VALUES (${created.id}, ${holdReason}, ${verifiedClient?.clientId ?? null})
            ON CONFLICT (claim_id) DO NOTHING
          `;
        }
        if (evidence) await tx.image.createMany({ data: evidence.map((file) => ({ ...file, claimId: created.id })) });
        if (corrects) {
          await tx.edge.createMany({ data: edges });
          await tx.node.updateMany({ where: { claimId: created.id, entType: 'CLAIM' }, data: { name: created.claim, descrip: graphText(created) } });
        }
        if (corrects && answering?.takesOver) {
          await tx.requestAnswer.update({ where: { claimId: created.id }, data: { signerKeyHash: answering.signerKeyHash } });
        }
        if (answering && !corrects) {
          await tx.requestAnswer.create({
            data: { claimId: created.id, requestId: answering.requestId, addsTo: answering.addsTo, signerKeyHash: answering.signerKeyHash }
          });
        }

        if (carryMediaFromClaimId) {
          // The old claim's media rows move to the new claim, kind by kind: a
          // photo carries unless this post brought images, a video carries
          // unless it brought a videoUrl. Partitioned in JS rather than by a
          // JSON-path filter so rows with absent/odd metadata behave predictably
          // (anything not marked type 'video' counts as a photo).
          const oldMedia = await (filesOf ?? inside).image.findMany({
            where: { claimId: carryMediaFromClaimId },
            select: { id: true, metadata: true }
          });
          const carryIds = oldMedia
            .filter(m => ((m.metadata as any)?.type === 'video' ? !hasNewVideo : !hasNewImages))
            .map(m => m.id);
          if (carryIds.length > 0) {
            const carried = await tx.image.updateMany({
              where: { id: { in: carryIds } },
              data: { claimId: created.id }
            });
            console.log(`Carried ${carried.count} media row(s) from replaced claim ${carryMediaFromClaimId} to ${created.id}`);
          }
        }

        return created;
      });
    } catch (e: any) {
      // DB unique constraint (subject, issuerId, claim, sourceURI, left(statement,500)).
      // The pre-check above matches full statement; this catches the >500-char edge and
      // any race — return 409 (never a 500) so the client can offer delete & replace.
      // Inside the transaction this also rolls back the replace-delete, so the old
      // claim is preserved when the new one collides with a different claim.
      if (e?.code === 'P2002') {
        // The same answer sent twice at once: the other one was saved.
        const saved = answerId && !corrects
          ? await prisma.requestAnswer.findFirst({ where: { signerKeyHash: answering!.signerKeyHash, addsTo: null } })
          : null;
        if (saved && hidden && !(await greyClaim(saved.claimId))) return res.status(409).json({ success: false, error: GONE_OUT, code: 'ALREADY_PUBLIC' });
        if (saved) return res.status(200).json({ success: true, claim: { id: saved.claimId } });
        const dup = await inside.claim.findFirst({
          where: {
            subject: claimData.subject,
            issuerId: claimData.issuerId,
            claim: claimData.claim,
            sourceURI: claimData.sourceURI,
            statement: claimData.statement
          }
        });
        return res.status(409).json({
          success: false,
          error: 'Duplicate claim exists',
          code: 'DUPLICATE_CLAIM',
          existingClaim: dup ? { id: dup.id, createdAt: dup.createdAt } : undefined,
          hint: 'Use replaceClaimId (or replace: true) to delete the existing claim and create a new one.'
        });
      }
      throw e;
    }

    console.log('Claim created successfully with ID:', newClaim.id);

    // Process base64 images if provided
    const imageRecords = [];
    const imageErrors = [];
    if (images && Array.isArray(images) && images.length > 0) {
      console.log(`Processing ${images.length} images...`);
      // Process images if provided - store directly in database
      for (let i = 0; i < images.length; i++) {
        const imageData = images[i];
        inLog(`Processing image ${i + 1}/${images.length}:`, {
          filename: imageData.filename,
          contentType: imageData.contentType,
          hasBase64: !!imageData.base64,
          hasMetadata: !!imageData.metadata,
          effectiveDate: imageData.effectiveDate
        });
        
        // Handle base64 image data
        if (imageData.base64) {
          try {
            console.log(`Processing image ${i + 1} base64 data...`);
            
            // Extract the base64 data (remove data:image/type;base64, prefix if present)
            const base64Data = imageData.base64.replace(/^data:image\/[a-z]+;base64,/, '');
            
            // Validate base64 can be decoded
            let imageBuffer: Buffer;
            try {
              imageBuffer = Buffer.from(base64Data, 'base64');
              console.log(`Image ${i + 1} decoded successfully, size: ${imageBuffer.length} bytes`);
            } catch (decodeError) {
              throw new Error(`Invalid base64 encoding: ${decodeError instanceof Error ? decodeError.message : String(decodeError)}`);
            }
            
            // Check buffer size
            if (imageBuffer.length === 0) {
              throw new Error('Decoded image buffer is empty');
            }
            
            if (imageBuffer.length > 10 * 1024 * 1024) { // 10MB limit
              throw new Error(`Image too large: ${Math.round(imageBuffer.length / 1024 / 1024)}MB (max 10MB)`);
            }
            
            // Generate a simple signature
            const signature = crypto
              .createHash('sha256')
              .update(imageBuffer)
              .digest('base64');
            
            // Upload to Backblaze B2 (same bucket as videos) instead of inlining base64 in the DB.
            const contentType = imageData.contentType || 'image/jpeg';
            const ext = IMAGE_EXT[contentType];
            if (!ext) {
              throw new Error(`Unsupported image type: ${contentType}`);
            }
            const userSeg = (userIdUri || 'anonymous').replace(/[^a-zA-Z0-9]/g, '_');
            const key = `images/${userSeg}/${Date.now()}_${crypto.randomBytes(8).toString('hex')}.${ext}`;
            let imageUrl: string;
            if (hidden) {
              imageUrl = await keepClosed(imageBuffer, ext);
            } else if (process.env.LT_STORAGE_KEY && process.env.LT_STORAGE_SECRET) {
              try {
                await getImageS3Client().upload({
                  Bucket: imageStorageBucket(),
                  Key: key,
                  Body: imageBuffer,
                  ContentType: contentType,
                  ACL: 'public-read',
                }).promise();
                imageUrl = `${imageStorageCdnUrl()}/${key}`;
                console.log(`Image ${i + 1} uploaded to B2: ${imageUrl} (${imageBuffer.length} bytes)`);
              } catch (uploadErr) {
                // Don't lose the image on a transient storage error — fall back to inline.
                console.error(`Image ${i + 1} B2 upload failed, storing inline as fallback:`, uploadErr instanceof Error ? uploadErr.message : uploadErr);
                imageUrl = `data:${contentType};base64,${base64Data}`;
              }
            } else {
              console.error(`Image ${i + 1}: LT_STORAGE not configured — storing inline (set LT_STORAGE_* to use B2)`);
              imageUrl = `data:${contentType};base64,${base64Data}`;
            }
            
            const imageRecord = await prisma.image.create({
              data: {
                claimId: newClaim.id,
                url: imageUrl, // Store as data URL
                digestMultibase: `f${signature}`, // Simple multibase encoding
                metadata: {
                  ...imageData.metadata,
                  contentType: imageData.contentType || 'image/jpeg',
                  filename: imageData.filename || `image_${i + 1}`
                },
                effectiveDate: imageData.effectiveDate ? new Date(imageData.effectiveDate) : new Date(),
                owner: userIdUri || '',
                signature
              }
            });
            
            imageRecords.push(imageRecord);
            console.log(`Image ${i + 1} database record created with ID:`, imageRecord.id);
          } catch (error) {
            const errorMsg = `Failed to process image ${i + 1}: ${error instanceof Error ? error.message : String(error)}`;
            console.error(errorMsg, error);
            imageErrors.push({
              index: i + 1,
              error: errorMsg,
              imageData: {
                filename: imageData.filename,
                contentType: imageData.contentType,
                hasBase64: !!imageData.base64,
                base64Length: imageData.base64?.length || 0,
                hasMetadata: !!imageData.metadata,
                effectiveDate: imageData.effectiveDate
              }
            });
            // Continue processing other images
          }
        } else {
          const errorMsg = `Image ${i + 1}: Missing base64 data`;
          console.error(errorMsg);
          imageErrors.push({
            index: i + 1,
            error: errorMsg,
            imageData: {
              keys: Object.keys(imageData),
              hasBase64: false
            }
          });
        }
      }
    }

    // Process videoUrl if provided (uploaded separately via /api/video/upload)
    if (videoUrl && typeof videoUrl === 'string' && videoUrl.trim().length > 0 && !hidden && !isOwnMediaUrl(videoUrl.trim())) {
      console.warn('Ignoring video URL outside our storage:', videoUrl.slice(0, 200));
    } else if (videoUrl && typeof videoUrl === 'string' && videoUrl.trim().length > 0) {
      inLog('Processing video URL:', videoUrl);
      try {
        const videoRecord = await attachVideo(newClaim.id, videoUrl.trim(), userIdUri || '');

        imageRecords.push(videoRecord);
        console.log('Video record created with ID:', videoRecord.id);
      } catch (videoError) {
        console.error('Failed to save video URL:', videoError);
        imageErrors.push({
          index: 'video',
          error: `Failed to save video: ${videoError instanceof Error ? videoError.message : String(videoError)}`,
          videoUrl
        });
      }
    }

    console.log('Starting background processes...');

    // Detect entities in the background
    // "name" in a claim body is who signed it, not what it is about. A client
    // that genuinely knows the subject's name sends subjectName.
    // A held answer names nothing but its own signer: anyone can type any name beside any link.
    const heldAnswer = !!answering && !!holdReason;
    // Nothing below copies a private claim, or a name in it, to the graph or to another network.
    if (answering && !hidden) await nameSigner(newClaim, !!corrects);
    if (!heldAnswer && !hidden) {
      await EntityDetector.processClaimEntities(newClaim, {
        sourceName: name,
        subjectName: subjectName ?? null,
      });
    }

// Still fine to run the heavy pipeline in background
     if (!holdReason && !hidden) {
       PipelineTrigger.processClaim(newClaim.id, subjectEntityType).catch(console.error);
     }
     // A validation by the partner that sent a held claim, or by a trusted person, releases it.
     if (claim === 'VALIDATES' && !hidden) {
       await releaseHeldClaim(subject, verifiedClient?.clientId ?? null, signerIsTrusted).catch(console.error);
     }
     // The signer of a held answer signed in, and has trust: they stand behind their own words.
     if (answering?.addsTo && answering.sawSignIn && signerIsTrusted) {
       await releaseAnswer(answering.addsTo).catch(console.error);
     }
     if (!heldAnswer && !hidden) AtprotoPublisher.publishClaim(newClaim, req.user?.did).catch(console.error);
    // Include image records in response
    const response: any = {
      success: true,
      claim: newClaim,
      ...(replacedClaimId ? { replaced: true, replacedClaimId } : {}),
      images: imageRecords.map(img => ({
        id: img.id,
        claimId: img.claimId,
        url: hidden ? closedAddress(img) : `/api/images/${img.id}`, // Always use the API endpoint for serving images
        contentType: (img.metadata as any)?.contentType || 'image/jpeg',
        filename: (img.metadata as any)?.filename || `image_${img.id}`,
        digestMultibase: img.digestMultibase,
        metadata: img.metadata,
        effectiveDate: img.effectiveDate,
        createdDate: img.createdDate,
        owner: img.owner,
        signature: img.signature
      })),
      imageProcessing: {
        total: images?.length || 0,
        successful: imageRecords.length,
        failed: imageErrors.length,
        errors: imageErrors.length > 0 ? imageErrors : undefined,
        summary: imageErrors.length > 0 ? 
          `${imageRecords.length}/${images?.length || 0} images processed successfully. ${imageErrors.length} failed.` :
          `All ${imageRecords.length} images processed successfully.`
      }
    };
    
    console.log('=== Response being sent ===');
    inLog('Response:', JSON.stringify(response, null, 2));
    console.log('===========================');
    
    return res.status(200).json(response);
  } catch (error) {
    console.error('=== Error creating claim ===');
    console.error('Error details:', error);
    console.error('Error stack:', error instanceof Error ? error.stack : 'No stack trace');
    console.error('============================');
    
    const errorResponse = {
      success: false,
      error: 'Failed to create claim',
      details: publicErrorDetail(error),
      timestamp: new Date().toISOString()
    };
    
    console.log('Error response being sent:', JSON.stringify(errorResponse, null, 2));
    return res.status(500).json(errorResponse);
  }
}

/**
 * Plain delete: remove a claim and its edges, leaving its media rows untouched.
 * Media is NEVER deleted — the Image rows survive (unlinked; their claimId now
 * points at a gone claim). Auth-gated to the SAME VERIFIED issuer (logged-in user
 * or valid API key) that created the claim — never a self-asserted body issuerId.
 */
export async function deleteClaim(req: AuthRequest, res: Response): Promise<Response | void> {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) {
      return res.status(400).json({ success: false, error: 'Invalid claim id' });
    }

    const claim = await (await databaseFor(req, id)).claim.findUnique({ where: { id }, select: { id: true, issuerId: true } });
    if (!claim) {
      return res.status(404).json({ success: false, error: 'Claim not found' });
    }

    const userId = req.user?.id;
    // Same rule as replace: accept ANY identity the caller actually proved.
    const verifiedClientIssuer = await getVerifiedClientIssuer(req);
    const verifiedIssuers = [
      ...(userId ? await userIssuerAliases(Number(userId)) : []),
      verifiedClientIssuer
    ].filter((v): v is string => Boolean(v));

    // An answer sent without an account belongs to whoever holds its key.
    const signerKeyHash = keyHash(req.headers[KEY_HEADER]);
    const ownAnswer = signerKeyHash
      ? await prisma.requestAnswer.findFirst({ where: { claimId: id, signerKeyHash } })
      : null;

    if (!ownAnswer && (!claim.issuerId || !verifiedIssuers.includes(claim.issuerId))) {
      return res.status(403).json({
        success: false,
        error: 'Not authorized to delete this claim',
        code: 'DELETE_FORBIDDEN',
        hint: 'Delete requires a verified issuer (logged-in user or API key) matching the one that created the claim.'
      });
    }

    // Edges reference the claim (FK); delete them, then the claim. Media is left in place.
    const deletedEdges = await prisma.edge.deleteMany({ where: { claimId: id } });
    await prisma.claim.delete({ where: { id } });
    await deleteAnswerParts(id);
    console.log(`Plain-deleted claim ${id} (${deletedEdges.count} edges; media preserved, never deleted)`);

    return res.json({
      success: true,
      deletedClaimId: id,
      note: 'Media rows preserved (unlinked). Claims are immutable.'
    });
  } catch (error) {
    console.error('Error deleting claim:', error);
    return res.status(500).json({ success: false, error: 'Failed to delete claim' });
  }
}

// Get claim by ID
export async function getClaim(req: Request, res: Response): Promise<Response | void> {
  console.log('=== GET /api/claims/:id - Request received ===');
  console.log('Request params:', JSON.stringify(req.params, null, 2));
  console.log('Request query:', JSON.stringify(req.query, null, 2));
  console.log('===============================================');

  try {
    const { id } = req.params;
    
    // Validate ID parameter
    const claimId = parseInt(id);
    if (isNaN(claimId) || claimId <= 0) {
      console.error('Invalid claim ID provided:', id);
      return res.status(400).json({ 
        success: false,
        error: 'Invalid claim ID',
        details: 'Claim ID must be a positive integer',
        received: { id }
      });
    }
    
    console.log('Fetching claim with ID:', claimId);
    
    const db = await databaseFor(req, claimId);
    const [claim, images] = await Promise.all([
      db.claim.findUnique({
        where: { id: claimId },
        include: {
          edges: {
            include: {
              startNode: true,
              endNode: true,
            },
          },
        },
      }),
      db.image.findMany({ where: { claimId } }),
    ]);

    if (!claim) {
      console.log('Claim not found with ID:', claimId);
      return res.status(404).json({ 
        success: false,
        error: 'Claim not found',
        details: `No claim exists with ID ${claimId}`,
        claimId
      });
    }
    
    console.log(`Found ${images.length} images for claim ${claimId}`);
    
    const response = {
      success: true,
      claim,
      images: images.filter(isPhotoOrVideo).map(formatMediaRecord),
      ...drawnNameOf(images),
      ...(await letterOn(images))
    };

    console.log('=== Response being sent ===');
    console.log('Response size - claim:', !!response.claim, 'images count:', response.images.length);
    console.log('===========================');

    return res.status(200).json(response);
  } catch (error) {
    console.error('=== Error fetching claim ===');
    console.error('Error details:', error);
    console.error('Error stack:', error instanceof Error ? error.stack : 'No stack trace');
    console.error('============================');
    
    const errorResponse = {
      success: false,
      error: 'Failed to fetch claim',
      details: publicErrorDetail(error),
      timestamp: new Date().toISOString(),
      requestParams: req.params
    };
    
    console.log('Error response being sent:', JSON.stringify(errorResponse, null, 2));
    return res.status(500).json(errorResponse);
  }
}

// Get claims for a subject and all linked subjects
export async function getClaimsBySubject(req: Request, res: Response) {
  console.log('=== GET /api/claims/subject/:uri - Request received ===');
  console.log('Request params:', JSON.stringify(req.params, null, 2));
  console.log('Request query:', JSON.stringify(req.query, null, 2));
  console.log('=======================================================');

  try {
    const { uri } = req.params;
    const { page = 1, limit = 50, includeLinked = 'true', depth = '1' } = req.query;

    // Validate query parameters
    const pageNum = boundedPage(page);
    const limitNum = boundedLimit(limit);
    const depthNum = Number(depth);
    
    if (isNaN(pageNum) || pageNum < 1) {
      console.error('Invalid page parameter:', page);
      return res.status(400).json({
        success: false,
        error: 'Invalid page parameter',
        details: 'Page must be a positive integer',
        received: { page }
      });
    }
    
    if (isNaN(limitNum) || limitNum < 1 || limitNum > 1000) {
      console.error('Invalid limit parameter:', limit);
      return res.status(400).json({
        success: false,
        error: 'Invalid limit parameter',
        details: 'Limit must be between 1 and 1000',
        received: { limit }
      });
    }
    
    if (!uri) {
      console.error('Missing URI parameter');
      return res.status(400).json({
        success: false,
        error: 'Missing URI parameter',
        details: 'URI parameter is required'
      });
    }
    
    // Try to decode as base64 first (new format)
    let decodedUri = uri;

    // Check if it looks like base64 (alphanumeric plus +/= and no URI characters)
    if (/^[A-Za-z0-9+/=]+$/.test(uri) && uri.length > 10) {
      try {
        // Attempt base64 decode
        const decoded = Buffer.from(uri, "base64").toString("utf-8");
        // Verify it's a valid URI by checking for URI scheme pattern
        // Any scheme followed by : is valid (http:, https:, urn:, did:, mailto:, etc.)
        if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(decoded)) {
          decodedUri = decoded;
          console.log("Decoded base64 URI:", decodedUri);
        }
      } catch (e) {
        // Not valid base64, use as-is
        console.log('URI is not valid base64, using as-is');
      }
    } else {
      // Old format - decode URI component
      try {
        decodedUri = decodeURIComponent(uri);
        console.log('Decoded URI component:', decodedUri);
      } catch (e) {
        console.log('Failed to decode URI component, using as-is');
      }
    }

    console.log("Getting claims for subject:", decodedUri);

    // Find all linked subjects if requested
    let subjectsToQuery = [decodedUri];

    if (includeLinked === "true") {
      const linkedSubjects = await findLinkedSubjects(decodedUri);
      subjectsToQuery = Array.from(linkedSubjects);
      console.log("Found linked subjects:", subjectsToQuery);
    }

    // Get claims for all linked subjects
    console.log(`Querying claims for ${subjectsToQuery.length} subjects with pagination (page: ${pageNum}, limit: ${limitNum})...`);
    const where = { id: { notIn: await heldClaimIds() }, subject: { in: subjectsToQuery } };
    const [claims, total] = await Promise.all([
      prisma.claim.findMany({
        where,
        orderBy: { effectiveDate: 'desc' },
        skip: (pageNum - 1) * limitNum,
        take: limitNum,
        include: {
          edges: {
            include: {
              startNode: true,
              endNode: true,
            },
          },
        },
      }),
      prisma.claim.count({ where }),
    ]);

    console.log(`Found ${claims.length} claims`);
    
    // Get images for all claims
    const claimIds = claims.map(claim => claim.id);
    console.log('Fetching images for claims...');
    const allImages = (await prisma.image.findMany({
      where: { claimId: { in: claimIds } }
    })).filter(isPhotoOrVideo);
    
    console.log(`Found ${allImages.length} total images`);
    
    // Group images by claimId using formatMediaRecord helper
    const imagesByClaimId = allImages.reduce((acc, img) => {
      if (!acc[img.claimId]) {
        acc[img.claimId] = [];
      }
      acc[img.claimId].push(formatMediaRecord(img));
      return acc;
    }, {} as Record<number, any[]>);

    // If depth=2, fetch endorsements (claims where subject is this claim's URI)
    let endorsementsByClaimId: Record<number, any[]> = {};
    let endorsementImages: Record<number, any[]> = {};

    if (depthNum === 2 && claimIds.length > 0) {
      console.log('Fetching endorsements for depth=2...');

      // Build claim URIs for all claims
      const proto = req.headers['x-forwarded-proto'] || req.protocol || 'https';
      const host = req.headers['x-forwarded-host'] || req.headers.host || '';
      const claimUris = claimIds.map(id => `${proto}://${host}/api/claim/${id}`);

      // Single query to get all endorsements
      const endorsements = (await prisma.claim.findMany({
        where: { subject: { in: claimUris } },
        orderBy: { effectiveDate: 'desc' }
      })).map((e) => ({ ...e, parent_claim_id: Number(/\/api\/claim\/(\d+)$/.exec(e.subject)?.[1]) }));

      console.log(`Found ${endorsements.length} endorsements`);

      // Get images for endorsements
      const endorsementIds = endorsements.map(e => e.id);
      if (endorsementIds.length > 0) {
        const endorsementImagesRaw = (await prisma.image.findMany({
          where: { claimId: { in: endorsementIds } }
        })).filter(isPhotoOrVideo);

        // Group endorsement images
        endorsementImages = endorsementImagesRaw.reduce((acc, img) => {
          if (!acc[img.claimId]) {
            acc[img.claimId] = [];
          }
          acc[img.claimId].push(formatMediaRecord(img));
          return acc;
        }, {} as Record<number, any[]>);
      }

      // Group endorsements by parent claim ID
      endorsementsByClaimId = endorsements.reduce((acc, endorsement) => {
        const parentId = endorsement.parent_claim_id;
        if (parentId) {
          if (!acc[parentId]) {
            acc[parentId] = [];
          }
          // Remove the helper field and add images
          const { parent_claim_id, ...endorsementData } = endorsement;
          acc[parentId].push({
            ...endorsementData,
            images: endorsementImages[endorsement.id] || []
          });
        }
        return acc;
      }, {} as Record<number, any[]>);
    }

    const response = {
      success: true,
      claims: claims.map(claim => ({
        ...claim,
        images: imagesByClaimId[claim.id] || [],
        ...(depthNum === 2 && { endorsements: endorsementsByClaimId[claim.id] || [] })
      })),
      linkedSubjects: subjectsToQuery,
      pagination: {
        page: pageNum,
        limit: limitNum,
        total,
        totalPages: Math.ceil(total / limitNum)
      },
      query: {
        originalUri: uri,
        decodedUri,
        includeLinked: includeLinked === 'true',
        depth: depthNum
      }
    };
    
    console.log('=== Response being sent ===');
    console.log('Response stats:', {
      claimsCount: response.claims.length,
      linkedSubjectsCount: response.linkedSubjects.length,
      totalClaims: response.pagination.total,
      currentPage: response.pagination.page,
      totalPages: response.pagination.totalPages

    });
    console.log('===========================');
    
    return res.status(200).json(response);
  } catch (error) {
    console.error('=== Error fetching claims by subject ===');
    console.error('Error details:', error);
    console.error('Error stack:', error instanceof Error ? error.stack : 'No stack trace');
    console.error('========================================');
    
    const errorResponse = {
      success: false,
      error: 'Failed to fetch claims',
      details: publicErrorDetail(error),
      timestamp: new Date().toISOString(),
      requestParams: req.params,
      requestQuery: req.query
    };
    
    console.log('Error response being sent:', JSON.stringify(errorResponse, null, 2));
    return res.status(500).json(errorResponse);
  }
}


/** Claim ids come from the table's own sequence, a private one's does not. */
export async function nextClaimId(exposure: Exposure = 'PUBLIC'): Promise<number> {
  if (exposure !== 'PUBLIC') return privateClaimId();
  const [row] = await prisma.$queryRaw<{ id: bigint }[]>`SELECT nextval(pg_get_serial_sequence('"Claim"', 'id')) AS id`;
  return Number(row.id);
}

/** A claim's words on its own node, as the graph pipeline writes them (claims_to_nodes make_description). */
const graphText = (claim: Claim) => [claim.stars ? `${claim.stars} out of 5` : '', claim.statement].filter(Boolean).join('\n');

// When a deleted claim was an answer, what its signer added goes with it, and so does
// their name in the graph: the address that carries it was made for this answer only.
async function deleteAnswerParts(answerId: number): Promise<void> {
  const parts = await prisma.requestAnswer.findMany({ where: { OR: [{ claimId: answerId }, { addsTo: answerId }] } });
  if (!parts.length) return;
  const ids = parts.map((p) => p.claimId);
  await prisma.$transaction([
    prisma.edge.deleteMany({ where: { claimId: { in: ids } } }),
    prisma.claim.deleteMany({ where: { id: { in: ids } } }),
    prisma.requestAnswer.deleteMany({ where: { claimId: { in: ids } } }),
    prisma.$executeRaw`DELETE FROM claim_holds WHERE claim_id = ANY(${ids})`,
    prisma.node.deleteMany({ where: { nodeUri: signerUri(answerId), edgesTo: { none: {} }, edgesFrom: { none: {} } } }),
  ]);
}

// An anonymous claim is allowed only as an answer someone asked for:
//  - a request link (its token, for the request's own subject). An answer to an
//    asker without trust is held out of public listings. Or
//  - a reply about a claim whose issuer is trusted enough to post (the
//    /endorse/:claimId request pages).
async function answerAllowed(body: any, subject: string): Promise<Pick<Answering, 'hold'> | null> {
  const token = typeof body?.inviteToken === 'string' ? body.inviteToken.trim() : '';
  if (token) {
    const invite = await prisma.testimonialRequest.findUnique({ where: { tokenHash: hashInviteToken(token) } });
    if (invite && invite.subjectUri === subject && (!invite.expiresAt || invite.expiresAt > new Date())) {
      return { hold: await holdForAnswer(invite) };
    }
  }
  const m = /\/claims\/(\d+)\/?$/.exec(subject || '');
  if (m) {
    const target = await inside.claim.findUnique({ where: { id: Number(m[1]) }, select: { issuerId: true } });
    const owner = await userIdFromIssuer(target?.issuerId ?? null);
    if (owner && (await trustScore(owner)).canWrite) return { hold: null };
  }
  // An open endorsement link (/e/<id>): the answer is about the request's subject,
  // and the request was posted by someone trusted.
  const askedIn = Number(body?.answersClaimId);
  if (Number.isInteger(askedIn) && askedIn > 0) {
    const ask = await inside.claim.findUnique({ where: { id: askedIn }, select: { subject: true, issuerId: true } });
    if (ask && ask.subject === subject) {
      const owner = await userIdFromIssuer(ask.issuerId);
      if (owner && (await trustScore(owner)).canWrite) return { hold: null };
    }
  }
  return null;
}

async function releaseHeldClaim(subject: string, clientId: string | null, byTrustedUser: boolean): Promise<void> {
  const m = /\/claims\/(\d+)\/?$/.exec(subject || '');
  if (!m) return;
  const id = Number(m[1]);
  const released = byTrustedUser
    ? await prisma.$executeRaw`DELETE FROM claim_holds WHERE claim_id = ${id}`
    : await prisma.$executeRaw`DELETE FROM claim_holds WHERE claim_id = ${id} AND client_id = ${clientId}`;
  if (released) PipelineTrigger.processClaim(id).catch(console.error);
}

/**
 * The graph shows an answer's signer by the name they typed, not by a piece of their address with us.
 * The pipeline may have made the node first; a name it took from the address gives way, any other stays.
 */
async function nameSigner(claim: Claim, corrected = false): Promise<void> {
  const nodeUri = claim.sourceURI;
  if (!claim.author || !nodeUri?.startsWith(`${getBaseUrl()}/`)) return;
  const known = await prisma.node.findUnique({ where: { nodeUri } });
  // signerUri is one signer's address and nobody else's: the name there is theirs to correct.
  const theirOwn = corrected && nodeUri === signerUri(claim.id);
  if (known && !theirOwn && !isPlaceholderName(nodeUri, known.name)) return;
  if (theirOwn) await prisma.uriEntity.updateMany({ where: { uri: nodeUri }, data: { name: claim.author } });
  const signer = { name: claim.author, entType: 'PERSON' as const };
  await prisma.node.upsert({ where: { nodeUri }, update: signer, create: { nodeUri, descrip: '', ...signer } });
}

/** A held answer whose signer now has trust: it and what they added become ordinary claims. */
async function releaseAnswer(answerId: number): Promise<void> {
  const parts = await prisma.requestAnswer.findMany({ where: { OR: [{ claimId: answerId }, { addsTo: answerId }] }, orderBy: { claimId: 'asc' } });
  for (const { claimId } of parts) {
    const released = await prisma.$executeRaw`DELETE FROM claim_holds WHERE claim_id = ${claimId}`;
    const claim = released ? await inside.claim.findUnique({ where: { id: claimId } }) : null;
    if (!claim) continue;
    await nameSigner(claim);
    await EntityDetector.processClaimEntities(claim, { sourceName: claim.author });
    PipelineTrigger.processClaim(claimId).catch(console.error);
    AtprotoPublisher.publishClaim(claim).catch(console.error);
  }
}
