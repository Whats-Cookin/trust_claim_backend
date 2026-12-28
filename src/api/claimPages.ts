// The app's own pages with their own title, description and picture in the markup, for search
// results and for links in messages. The app is the same one nginx serves; it takes over from here.

import type { Request, Response } from 'express';
import { prisma } from '../lib/prisma';
import { claimMeta, Meta, tidyName } from '../lib/claimMeta';
import { day } from '../lib/letter/letter';
import { loadPiece } from '../lib/piece';
import { piecePost } from '../lib/pieceImage';
import { claimUri, signerUri } from '../lib/requests';
import { getBaseUrl } from '../lib/validators';
import { viewNamed, viewRoutes } from '../views';
import { endorsement } from '../views/endorsement';
import { once } from './requestViews';
import { appPageHeaders, spaShell } from './testimonialRequests';

interface Head extends Meta { canonical: string; image?: string; index: boolean }

const DESCRIPTION = 'The LinkedClaims ecosystem: the open standard for portable, verifiable trust claims, plus the platforms and developer tools built on it.';
const claimIdIn = (uri: string) => Number(/\/claims\/(\d{1,9})\/?$/.exec(uri)?.[1]) || 0;

async function nameOf(uri: string, deep = true): Promise<string> {
  // A claim about a claim is about whoever that one is about.
  const inner = deep ? claimIdIn(uri) : 0;
  const claim = inner ? await prisma.claim.findUnique({ where: { id: inner }, select: { subject: true } }) : null;
  if (claim) return nameOf(claim.subject, false);
  const node = await prisma.node.findUnique({ where: { nodeUri: uri }, select: { name: true } });
  return tidyName(node?.name, uri);
}

/** Null: there is no such claim. */
async function claimHead(id: number): Promise<Head | null> {
  const claim = await prisma.claim.findUnique({ where: { id } });
  if (!claim) return null;
  const [about, by, held] = await Promise.all([
    nameOf(claim.subject),
    claim.author?.trim() || (claim.sourceURI && claim.sourceURI !== signerUri(id) ? nameOf(claim.sourceURI) : ''),
    prisma.$queryRaw<unknown[]>`SELECT 1 FROM claim_holds WHERE claim_id = ${id}`,
  ]);
  return {
    ...claimMeta(claim, about, by, day(claim.effectiveDate ?? claim.createdAt)),
    canonical: claimUri(id),
    image: `${getBaseUrl()}/api/og-image/${id}?v=2`,
    index: !held.length,
  };
}

async function wallHead(subject: unknown): Promise<Head> {
  const root = `${getBaseUrl()}/wall`;
  if (typeof subject !== 'string' || !subject || subject.length > 2000) return { title: 'Endorsements', description: DESCRIPTION, canonical: root, index: false };
  const about = await nameOf(subject);
  return { title: `Endorsements for ${about}`, description: `Endorsements for ${about} · ${subject}`, canonical: `${root}?subject=${encodeURIComponent(subject)}`, index: true };
}

const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function sendPage(res: Response, head: Head | null): Response {
  const shell = spaShell();
  if (!shell) return res.status(500).send('App is not built');
  const page: Head = head ?? { title: 'Not found', description: '', canonical: '', index: false };
  const og: [string, string][] = [
    ['og:type', 'article'], ['og:site_name', 'LinkedTrust'], ['og:title', page.title], ['og:description', page.description], ['og:url', page.canonical],
    ...(page.image ? ([['og:image', page.image], ['og:image:width', '1200'], ['og:image:height', '630']] as [string, string][]) : []),
  ];
  const tags = [
    ...og.filter(([, value]) => value).map(([name, value]) => `<meta property="${name}" content="${escapeHtml(value)}" />`),
    page.description && `<meta name="description" content="${escapeHtml(page.description)}" />`,
    `<meta name="twitter:card" content="${page.image ? 'summary_large_image' : 'summary'}" />`,
    page.index ? `<link rel="canonical" href="${escapeHtml(page.canonical)}" />` : '<meta name="robots" content="noindex" />',
  ].filter(Boolean);
  const html = shell
    .replace(/<title>[^<]*<\/title>/i, () => `<title>${escapeHtml(page.title)} | LinkedTrust</title>`)
    .replace('</head>', () => `${tags.join('\n    ')}\n  </head>`);
  appPageHeaders(res);
  // nginx's pages can be framed; these were its pages.
  res.removeHeader('X-Frame-Options');
  return res.status(head ? 200 : 404).set('Cache-Control', 'no-cache').type('html').send(html);
}

// GET /claims/:id and the other pages of one claim. One address of them all is the one to index.
export async function renderClaimPage(req: Request, res: Response): Promise<any> {
  const { id } = req.params;
  if (/^\d{1,9}$/.test(id)) return sendPage(res, await claimHead(Number(id)));
  return sendPage(res, { title: tidyName(null, id), description: '', canonical: '', index: false });
}
export async function renderFeed(_req: Request, res: Response): Promise<any> {
  return sendPage(res, { title: 'Latest claims', description: DESCRIPTION, canonical: `${getBaseUrl()}/feed`, index: true });
}
export async function renderWall(req: Request, res: Response): Promise<any> {
  return sendPage(res, await wallHead(req.query.subject));
}

// GET /api/page-title/:id : the same title, when the app opens a claim without loading a page.
export async function getPageTitle(req: Request, res: Response): Promise<any> {
  const head = /^\d{1,9}$/.test(req.params.id) ? await claimHead(Number(req.params.id)) : null;
  return head ? res.json({ title: `${head.title} | LinkedTrust` }) : res.status(404).json({ error: 'Not found' });
}

// GET /api/og-image/:claimId : the finished-piece card, for any claim.
export async function getClaimPost(req: Request, res: Response): Promise<any> {
  const id = /^\d{1,9}$/.test(req.params.claimId) ? Number(req.params.claimId) : 0;
  const piece = id ? await loadPiece(id) : null;
  if (!piece) return res.status(404).json({ error: 'Claim not found' });
  const look = (viewNamed(piece.view) ?? endorsement).look;
  const picture = await once(`claim-post:${id}:${piece.version}`, async () => {
    const name = piece.name && tidyName(piece.name, piece.link ?? piece.name);
    const link = piece.link?.replace(/[?#].*$/, '') ?? null;
    const on = { ...piece.on, name: piece.view ? piece.on.name : await nameOf(piece.on.link) };
    return piecePost({ ...piece, name, on, link: link && tidyName(null, link) !== name ? link : null }, look);
  });
  return res.type('jpg').set('Cache-Control', 'public, max-age=3600').send(picture);
}

// GET /sitemap.xml : the pages people come for, and claims with words in them. Single expenses
// (funds_for_purpose) and bare approvals say nothing in a search.
let map: { at: number; xml: string } | null = null;
export async function getSitemap(_req: Request, res: Response): Promise<any> {
  if (!map || Date.now() - map.at > 60 * 60 * 1000) {
    const claims = await prisma.$queryRaw<{ id: number; changed: Date }[]>`
      SELECT c.id, c."lastUpdatedAt" AS changed FROM "Claim" c
      WHERE length(trim(coalesce(c.statement, ''))) > 20 AND lower(c.claim) NOT IN ('funds_for_purpose', 'validates')
        AND NOT EXISTS (SELECT 1 FROM claim_holds h WHERE h.claim_id = c.id)
      ORDER BY c.id DESC LIMIT 49000`;
    const pages = [...viewRoutes, 'feed'].map((route) => `<url><loc>${getBaseUrl()}/${route}</loc></url>`);
    const urls = claims.map((c) => `<url><loc>${claimUri(c.id)}</loc><lastmod>${c.changed.toISOString().slice(0, 10)}</lastmod></url>`);
    map = { at: Date.now(), xml: `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${[...pages, ...urls].join('\n')}\n</urlset>\n` };
  }
  return res.type('application/xml').set('Cache-Control', 'public, max-age=3600').send(map.xml);
}
