import { Request, Response } from 'express';
import { prisma } from '../lib/prisma';
import { endInWords } from '../lib/shown';

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function truncate(str: string, len: number): string {
  if (str.length <= len) return str;
  return str.substring(0, len - 1) + '\u2026';
}

interface ClaimData {
  id: number;
  statement: string | null;
  claim: string;
  subject: string;
  stars: number | null;
  aspect: string | null;
  issuerId: string | null;
  effectiveDate: Date | null;
  subjectName: string;
  issuerName: string;
  hasVideo: boolean;
}

async function getClaimData(claimId: number): Promise<ClaimData | null> {
  const claim = await prisma.claim.findUnique({
    where: { id: claimId },
    include: {
      edges: {
        include: {
          startNode: true,
          endNode: true,
        },
      },
    },
  });

  if (!claim) return null;

  // Get names from edges
  let subjectName = '';
  let issuerName = '';

  for (const edge of claim.edges) {
    if (edge.label === 'subject' && edge.endNode) {
      subjectName = edge.endNode.name || '';
    }
    if (edge.label === 'source' && edge.endNode) {
      issuerName = edge.endNode.name || '';
    }
  }

  // Check for video
  const images = await prisma.image.findMany({
    where: { claimId: claim.id },
  });

  const hasVideo = images.some(img => {
    const meta = img.metadata as any;
    return meta?.type === 'video' ||
      (img.url && /\.(webm|mp4|ogg|mov)$/i.test(img.url));
  });

  return {
    id: claim.id,
    statement: claim.statement,
    claim: claim.claim,
    subject: claim.subject,
    stars: claim.stars,
    aspect: claim.aspect,
    issuerId: claim.issuerId,
    effectiveDate: claim.effectiveDate,
    subjectName: subjectName || endInWords(claim.subject),
    issuerName: issuerName || endInWords(claim.issuerId || 'Someone'),
    hasVideo,
  };
}

/**
 * GET /api/share/:claimId
 * Returns HTML with OpenGraph meta tags for social sharing previews.
 * LinkedIn/Twitter/etc fetch this and get the og:tags.
 * Humans get redirected to the SPA.
 */
export async function getSharePage(req: Request, res: Response): Promise<Response | void> {
  try {
    const claimId = parseInt(req.params.claimId);
    if (isNaN(claimId) || claimId <= 0) {
      return res.status(400).send('Invalid claim ID');
    }

    const data = await getClaimData(claimId);
    if (!data) {
      return res.status(404).send('Claim not found');
    }

    const frontendUrl = process.env.FRONTEND_URL || process.env.BASE_URL || 'https://live.linkedtrust.us';
    // og:image URL must be publicly reachable — use frontend URL since nginx routes /api/* to backend
    const publicBaseUrl = frontendUrl;

    const title = `${escapeHtml(truncate(data.issuerName, 30))} endorsed ${escapeHtml(truncate(data.subjectName, 30))}`;
    const description = data.statement
      ? escapeHtml(truncate(data.statement, 200))
      : `An endorsement on LinkedTrust`;
    const ogImageUrl = `${publicBaseUrl}/api/og-image/${claimId}`;
    const canonicalUrl = `${frontendUrl}/present/${claimId}`;

    const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>${title} | LinkedTrust</title>

  <!-- OpenGraph (LinkedIn, Facebook, etc) -->
  <meta property="og:title" content="${title}">
  <meta property="og:description" content="${description}">
  <meta property="og:image" content="${ogImageUrl}">
  <meta property="og:image:width" content="1200">
  <meta property="og:image:height" content="627">
  <meta property="og:url" content="${canonicalUrl}">
  <meta property="og:type" content="article">
  <meta property="og:site_name" content="LinkedTrust">

  <!-- Twitter Card -->
  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:title" content="${title}">
  <meta name="twitter:description" content="${description}">
  <meta name="twitter:image" content="${ogImageUrl}">

  <!-- Redirect humans to the SPA -->
  <meta http-equiv="refresh" content="0;url=${canonicalUrl}">
  <link rel="canonical" href="${canonicalUrl}">
</head>
<body>
  <p>Redirecting to <a href="${canonicalUrl}">${title}</a>...</p>
</body>
</html>`;

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    return res.send(html);
  } catch (error) {
    console.error('Error generating share page:', error);
    return res.status(500).send('Internal server error');
  }
}
