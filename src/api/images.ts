import { Request, Response } from 'express';
import { closedFile } from '../lib/closedFiles';
import { databaseForFiles } from '../lib/exposure';
import { prisma } from '../lib/prisma';
import { isClosed } from '../lib/shown';

// Get image by ID and redirect to URL
export async function getImage(req: Request, res: Response): Promise<Response | void> {
  try {
    const { id } = req.params;
    const imageId = parseInt(id);
    
    if (isNaN(imageId) || imageId <= 0) {
      return res.status(400).json({ error: 'Invalid image ID' });
    }
    
    const image = await databaseForFiles(req).image.findUnique({
      where: { id: imageId }
    });
    
    if (!image) {
      return res.status(404).json({ error: 'Image not found' });
    }
    
    // A file of a private claim, for its signer
    if (isClosed(image.url)) {
      const file = closedFile(image.url);
      if (!file) return res.status(404).json({ error: 'Image not found' });
      return res.set({ 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' })
        .type((image.metadata as any)?.contentType || 'application/octet-stream')
        .sendFile(file, { dotfiles: 'allow' });
    }

    // If it's a data URL, serve it directly
    if (image.url.startsWith('data:')) {
      // Only raster image types are served from our origin; never HTML or SVG.
      const declared = String((image.metadata as any)?.contentType || 'image/jpeg').toLowerCase();
      const contentType = /^image\/(jpeg|jpg|png|gif|webp|avif)$/.test(declared) ? declared : 'application/octet-stream';
      res.setHeader('Content-Type', contentType);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'public, max-age=31536000'); // Cache for 1 year
      
      // Extract base64 data from data URL
      const base64Data = image.url.split(',')[1];
      const imageBuffer = Buffer.from(base64Data, 'base64');
      
      res.setHeader('Content-Length', imageBuffer.length);
      res.send(imageBuffer);
    } else if (image.url.includes('undefined.s3.undefined') || image.url === 'string') {
      // Handle broken AWS URLs or invalid URLs
      console.log(`Broken image URL detected for image ${imageId}: ${image.url}`);
      
      // Return a 1x1 transparent PNG as placeholder
      const transparentPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
      res.setHeader('Content-Type', 'image/png');
      res.setHeader('Content-Length', transparentPng.length);
      res.setHeader('Cache-Control', 'public, max-age=3600'); // Cache for 1 hour
      res.send(transparentPng);
    } else {
      // Redirect to the actual URL so <img> and <video> tags work directly
      if (!/^https?:\/\//i.test(image.url)) {
        return res.status(404).json({ error: 'Image not found' });
      }
      return res.redirect(302, image.url);
    }
  } catch (error) {
    console.error('Error serving image:', error);
    res.status(500).json({ error: 'Failed to serve image' });
  }
}

// Get image metadata without binary data
export async function getImageMetadata(req: Request, res: Response): Promise<Response | void> {
  try {
    const { id } = req.params;
    const imageId = parseInt(id);
    
    if (isNaN(imageId) || imageId <= 0) {
      return res.status(400).json({ error: 'Invalid image ID' });
    }
    
    const image = await prisma.image.findUnique({
      where: { id: imageId },
      select: {
        id: true,
        claimId: true,
        url: true,
        digestMultibase: true,
        metadata: true,
        effectiveDate: true,
        createdDate: true,
        owner: true,
        signature: true
      }
    });
    
    if (!image) {
      return res.status(404).json({ error: 'Image not found' });
    }
    
    // Extract contentType and filename from metadata for backward compatibility
    const metadata = image.metadata as any;
    const response = {
      ...image,
      contentType: metadata?.contentType || 'image/jpeg',
      filename: metadata?.filename || `image_${image.id}`
    };
    
    res.json(response);
  } catch (error) {
    console.error('Error fetching image metadata:', error);
    res.status(500).json({ error: 'Failed to fetch image metadata' });
  }
} 