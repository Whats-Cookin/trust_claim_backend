// The request path, for every view in src/views:
//   /<route>            ask
//   /<route>/<token>    the link that gets sent: the other person answers here, whoever opens it
//   /<route>/<token>/mine   the page of the person who asked: their link, and the answers
//   /<route>/<claim id> the finished piece
// These pages are served from here, not by nginx's static shell, so a link in a message or a
// post shows its own title and picture, and the page opens with its data already in it.

import { NextFunction, Request, Response } from 'express';
import type { Exposure, Image, TestimonialRequest } from '@prisma/client';
import { inside, prisma } from '../lib/prisma';
import { AuthRequest } from '../lib/auth';
import { askedExposure, databaseFor, GONE_OUT, greyClaim, isPrivate, privateAnswersTo, publicAnswersTo } from '../lib/exposure';
import { GREY_NAME, isClosed } from '../lib/shown';
import { canSendCodes, checkCode, emailAddress, sendCode } from '../lib/emailCodes';
import { attachDrawnName, attachVideo, inkPicture, isOwnMediaUrl, isVideo, videoStill } from '../lib/media';
import { documentOf, MAX_LETTER, RequestDocument, shown, ShownDocument } from '../lib/letter/documents';
import { letterOn, letterProblem, makeLetter } from '../lib/letter/letter';
import { additionsTo, EMAIL_CLAIM, loadPiece, Piece, SIGN_INS, unsignedBy, VOUCH } from '../lib/piece';
import { askPost, piecePicture, piecePost, requestPost } from '../lib/pieceImage';
import { qrSvg } from '../lib/qr';
import { claimUri, holdForAnswer, KEY_HEADER, keyHash, shortLink, signerUri, typedName } from '../lib/requests';
import { userIssuerDid } from '../lib/userIdentity';
import { getBaseUrl } from '../lib/validators';
import { webLink } from '../lib/webLink';
import { quoted, RATED, RequestView, viewNamed } from '../views';
import { nextClaimId } from './claims';
import { appPageHeaders, hashInviteToken, readAsker, spaShell } from './testimonialRequests';

const MAX_WORDS = 5000;
const isPieceId = (id: string) => /^\d{1,9}$/.test(id);
const isToken = (id: string) => /^[a-z0-9]{4,64}$/.test(id);
const named = (words: string, name: string) => words.replace('{name}', () => name);

// ── What a page shows ────────────────────────────────────────────────────────

type Page =
  | { page: 'ask'; view: RequestView; example: Piece | null }
  | { page: 'request'; view: RequestView; mine: boolean; token: string; name: string; link: string; expired: boolean; document: ShownDocument | null; unsigned: { by: string } | null }
  | { page: 'piece'; view: RequestView; piece: Piece; emailCodes: boolean }
  | { page: 'gone'; view: RequestView };

export async function requestFor(token: string): Promise<TestimonialRequest | null> {
  return isToken(token) ? prisma.testimonialRequest.findUnique({ where: { tokenHash: hashInviteToken(token) } }) : null;
}
const isExpired = (request: TestimonialRequest) => !!request.expiresAt && request.expiresAt < new Date();
/** The file its asker put with a letter's request. */
const documentOn = async (view: RequestView, request: TestimonialRequest | null): Promise<RequestDocument | null> =>
  view.letter && request?.documentUrl ? documentOf(request.documentUrl) : null;
/** The letter its asker put here before its author signed it, and the author it names. */
async function unsignedOn(request: TestimonialRequest): Promise<{ by: string; claimId: number; file?: string } | null> {
  if (!request.ownerKeyHash) return null;
  const answer = await prisma.requestAnswer.findFirst({ where: { requestId: request.id, addsTo: null, signerKeyHash: request.ownerKeyHash } });
  const claim = answer && (await inside.claim.findUnique({ where: { id: answer.claimId } }));
  const by = claim && unsignedBy(claim);
  if (!by) return null;
  const media = await inside.image.findMany({ where: { claimId: claim.id } });
  return { by, claimId: claim.id, file: letterOn(media)?.original };
}
/** For the page: only while the PDF there is the one that was put up. */
async function unsignedNow(request: TestimonialRequest, document: RequestDocument | null) {
  const there = document?.kind === 'pdf' ? await unsignedOn(request) : null;
  if (!there || there.file !== document!.digest) return null;
  const claim = await prisma.claim.findUnique({ where: { id: there.claimId }, select: { author: true } });
  return { by: claim?.author ?? GREY_NAME };
}
const askerOf = (request: TestimonialRequest) => request.subjectName || shortLink(request.subjectUri);

/** The view's example, with the part of its words the view quotes. */
async function exampleOf(view: RequestView): Promise<Piece | null> {
  if (!view.example) return null;
  const piece = await loadPiece(view.example.claimId);
  if (!piece) {
    console.error(`The example of ${view.route} is claim ${view.example.claimId}, which is not here`);
    return null;
  }
  const { quote, crop } = view.example;
  return {
    ...piece,
    words: quoted(piece.words, quote),
    stars: view.stars ? piece.stars : null,
    video: piece.video && { ...piece.video, crop },
  };
}

/** `mine`: the asker's own page, and not the link they send. */
async function pageFor(view: RequestView, id: string | undefined, mine = false): Promise<Page> {
  if (!id) return { page: 'ask', view, example: await exampleOf(view) };
  if (isPieceId(id)) {
    const piece = await loadPiece(Number(id));
    return piece?.view === view.route ? { page: 'piece', view: viewNamed(piece.savedAs) ?? view, piece, emailCodes: canSendCodes() } : { page: 'gone', view };
  }
  const request = await requestFor(id);
  const asked = viewNamed(request?.view);
  const document = asked?.route === view.route ? await documentOn(asked, request) : null;
  return request && asked?.route === view.route
    ? { page: 'request', view: asked, mine, token: id, name: askerOf(request), link: request.subjectUri, expired: isExpired(request), document: document && shown(id, document), unsigned: await unsignedNow(request, document) }
    : { page: 'gone', view };
}

// GET /api/request-views/:route/:id? : the same data, for moving between pages without loading again.
export async function getPage(req: Request, res: Response): Promise<any> {
  const view = viewNamed(req.params.route);
  if (!view) return res.status(404).json({ error: 'Not found' });
  const page = await pageFor(view, req.params.id);
  return res.status(page.page === 'gone' ? 404 : 200).json(page);
}

// ── The page itself ──────────────────────────────────────────────────────────

const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function preview(page: Page): { title: string; description: string; url: string; image: string | null; index: boolean } {
  const { view } = page;
  const root = `${getBaseUrl()}/${view.route}`;
  switch (page.page) {
    case 'ask':
      return { ...view.post, url: root, image: `${root}/post.jpg`, index: true };
    case 'request':
      return {
        title: named(view.words.asked, page.name),
        description: view.words.effort,
        url: `${root}/${page.token}`,
        image: `${root}/${page.token}/post.jpg`,
        index: false,
      };
    case 'piece':
      return {
        title: page.piece.letter ? named(view.words.asked, page.piece.on.name) : `${page.piece.name} on ${page.piece.on.name}`,
        description: page.piece.letter ? `${page.piece.name}, ${page.piece.when}` : page.piece.words.slice(0, 200),
        url: page.piece.address,
        image: `${root}/${page.piece.id}/post.jpg?v=${page.piece.version}`,
        index: false,
      };
    default:
      return { title: view.post.title, description: view.post.description, url: root, image: null, index: false };
  }
}

/** The page's heading, there before the app is: these links open on phones, in someone else's in-app browser. */
function firstPaint(page: Page): string {
  const { words, route } = page.view;
  const heading = {
    ask: () => `${words.title} ${words.titleWord}`,
    request: () => (page.page === 'request' && !page.expired && !page.mine ? named(words.asked, page.name) : ''),
    piece: () => (page.page === 'piece' ? page.piece.on.name : ''),
    gone: () => '',
  }[page.page]();
  const large = page.page === 'ask';
  return `<div style="min-height:100vh;background:#fafaf8;color:#1a1a1a;font-family:'Public Sans',-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif" data-view="${route}">` +
    `<div style="height:61px;background:#fff;border-bottom:1px solid #dcdcd8;box-sizing:border-box;padding:0 20px 0 54px;font-weight:800;font-size:18.4px;line-height:60px">Linked<span style="color:#00b2e5;margin-left:6.4px">Trust</span></div>` +
    `<h1 style="max-width:664px;margin:0 auto;padding:${large ? 40 : 28}px 16px;font-size:${large ? 36 : 24}px;line-height:1.2;font-weight:700">${escapeHtml(heading)}</h1></div>`;
}

export function renderPage(view: RequestView, mine = false) {
  return async (req: Request, res: Response): Promise<any> => {
    const shell = spaShell();
    if (!shell) return res.status(500).send('App is not built');
    const page = await pageFor(view, req.params.id, mine);
    // A private piece has its record page, which says that it is private.
    if (page.page === 'gone' && isPieceId(req.params.id ?? '') && (await greyClaim(Number(req.params.id)))) return res.redirect(302, claimUri(Number(req.params.id)));
    // Sent by mistake, the asker's page still previews as their link, and opens it: only their key opens the page.
    const { title, description, url, image, index } = preview(page);
    const { many } = view.words;
    const tab = page.page === 'request' && page.mine ? `${many[0].toUpperCase()}${many.slice(1)} for ${page.name}` : title;
    const tags: [string, string][] = [
      ['og:type', 'website'], ['og:site_name', 'LinkedTrust'], ['og:title', title], ['og:description', description], ['og:url', url],
      ...(image ? ([['og:image', image], ['og:image:width', '1200'], ['og:image:height', '630']] as [string, string][]) : []),
    ];
    const head = [
      ...tags.map(([name, value]) => `<meta property="${name}" content="${escapeHtml(value)}" />`),
      `<meta name="description" content="${escapeHtml(description)}" />`,
      `<meta name="twitter:card" content="${image ? 'summary_large_image' : 'summary'}" />`,
      index ? `<link rel="canonical" href="${escapeHtml(url)}" />` : '<meta name="robots" content="noindex" />',
      `<script>window.__REQUEST_PAGE__ = ${JSON.stringify(page).replace(/</g, '\\u003c')};</script>`,
    ].join('\n    ');
    const html = shell
      .replace(/<title>[^<]*<\/title>/i, () => `<title>${escapeHtml(tab)} | LinkedTrust</title>`)
      .replace('</head>', () => `${head}\n  </head>`)
      .replace(/<div id="root"[^>]*>/i, (root) => `${root}${firstPaint(page)}`);

    appPageHeaders(res);
    res.set('Cache-Control', 'no-store');
    return res.status(page.page === 'gone' ? 404 : 200).type('html').send(html);
  };
}

// ── Pictures ─────────────────────────────────────────────────────────────────

/** Pictures are drawn once for each version and kept while the server runs. */
const drawn = new Map<string, Promise<Buffer>>();
const MAX_DRAWN = 200;
export function once(key: string, draw: () => Promise<Buffer>): Promise<Buffer> {
  const known = drawn.get(key);
  if (known) return known;
  const work = draw();
  drawn.set(key, work);
  work.catch(() => drawn.delete(key));
  if (drawn.size > MAX_DRAWN) drawn.delete(drawn.keys().next().value as string);
  return work;
}
const DAY = 'public, max-age=86400';

// GET /<route>/post.jpg and /<route>/<id>/post.jpg
export function renderPost(view: RequestView) {
  return async (req: Request, res: Response): Promise<any> => {
    const page = await pageFor(view, req.params.id);
    if (page.page === 'gone') return res.status(404).json({ error: 'Not found' });
    const key = page.page === 'ask' ? `ask:${view.route}` : page.page === 'request' ? `request:${page.token}:${page.name}` : `post:${page.piece.id}:${page.piece.version}:${page.piece.name}:${page.piece.on.name}`;
    const picture = await once(key, () =>
      page.page === 'ask' ? askPost(view, page.example)
        : page.page === 'request' ? requestPost(named(view.words.asked, page.name), view.words.effort, view.look)
          : piecePost(page.piece, view.look));
    return res.type('jpg').set('Cache-Control', DAY).send(picture);
  };
}

// GET /api/claims/:id/picture.png : the finished piece as a picture to keep.
export async function getPicture(req: Request, res: Response): Promise<any> {
  const piece = isPieceId(req.params.id) ? await loadPiece(Number(req.params.id)) : null;
  if (!piece) return res.status(404).json({ error: 'Not found' });
  const picture = await once(`picture:${piece.id}:${piece.version}:${piece.name}:${piece.on.name}`, () => piecePicture(piece, viewNamed(piece.view)?.look));
  return res.type('png').set('Cache-Control', DAY).send(picture);
}

// GET /api/claims/:id/qr.svg
export async function getQr(req: Request, res: Response): Promise<any> {
  const piece = isPieceId(req.params.id) ? await loadPiece(Number(req.params.id)) : null;
  if (!piece) return res.status(404).json({ error: 'Not found' });
  return res.type('svg').set('Cache-Control', DAY).send(qrSvg(piece.address));
}

// GET /api/claims/:id/still.jpg : a frame of the claim's video.
export async function getStill(req: Request, res: Response): Promise<any> {
  const claimId = isPieceId(req.params.id) ? Number(req.params.id) : 0;
  // Media rows outlive a deleted claim; its pictures do not.
  const [claim, media] = await Promise.all([
    prisma.claim.findUnique({ where: { id: claimId }, select: { id: true } }),
    prisma.image.findMany({ where: { claimId }, orderBy: { id: 'desc' } }),
  ]);
  const video = claim && media.find(isVideo);
  const still = video ? await videoStill(video) : null;
  if (!still) return res.status(404).json({ error: 'Not found' });
  return res.set('Cache-Control', DAY).sendFile(still.file);
}

// ── Answers ──────────────────────────────────────────────────────────────────

// GET /api/testimonial-requests/:token/answers : for whoever holds the asker's key.
export async function listAnswers(req: Request, res: Response): Promise<any> {
  const request = await requestFor(req.params.token);
  const key = keyHash(req.headers[KEY_HEADER]);
  if (!request?.view || !key || request.ownerKeyHash !== key) return res.status(404).json({ error: 'Not found' });
  const { ids, db } = await publicAnswersTo(request.id);
  const answers = (await Promise.all(ids.map((id) => loadPiece(id, db)))).filter(Boolean);
  return res.set('Cache-Control', 'no-store').json({ answers });
}

// PUT /api/testimonial-requests/:token { name, link } : whoever holds the asker's key puts their
// name or link right, and the link they sent stays the same. An answer is signed about the link it
// was asked for, so after the first one the request stands. A private one does not hold it: that would
// tell the asker that it is there. It stays about the link it was signed for.
export async function changeRequest(req: Request, res: Response): Promise<any> {
  const request = await requestFor(req.params.token);
  const view = viewNamed(request?.view);
  const key = keyHash(req.headers[KEY_HEADER]);
  if (!request || !view || !key || request.ownerKeyHash !== key) return res.status(404).json({ error: 'Not found' });
  const asker = await readAsker(view, req.body);
  if ('error' in asker) return res.status(400).json(asker);
  const { count } = await prisma.testimonialRequest.updateMany({
    where: { id: request.id, answers: { every: { claimId: { in: await privateAnswersTo(request.id) } } } },
    data: { subjectName: asker.name, requesterName: asker.name, subjectUri: asker.link },
  });
  return count ? res.json(asker) : res.status(409).json({ error: 'Someone has already answered' });
}

/** What a signer sent, as the body of the view's claim, or what is wrong and in which box. */
function readAnswer(view: RequestView, sent: any, hasVideo: boolean, document: RequestDocument | null) {
  const wrong = view.letter && letterProblem(sent, document);
  if (wrong) return wrong;
  // The words of a PDF stay in the PDF.
  const statement = typeof sent?.words === 'string' && sent.file === undefined ? sent.words.trim() : '';
  if (!statement && !hasVideo && !view.letter) return { field: 'words', error: 'Write a few words or record a video' };
  const max = view.letter ? MAX_LETTER : MAX_WORDS;
  if (statement.length > max) return { field: 'words', error: `Up to ${max} letters` };
  const author = typedName(sent?.name);
  if (!author) return { field: 'name', error: 'Write your name' };
  const given = view.stars && [1, 2, 3, 4, 5].includes(sent.stars) ? (sent.stars as number) : null;
  return {
    claim: given ? RATED : view.claim,
    statement: statement || undefined,
    howKnown: 'FIRST_HAND',
    author,
    ...(given && { stars: given, score: (given - 2.5) / 2.5 }), // field-reference.md: score from stars
  };
}
/** The letter as a PDF, to be signed and saved with its claim. */
async function letterFor(view: RequestView, request: TestimonialRequest, sent: any, said: { statement?: string; author: string }, claimId: number, closed: boolean, media: Image[] = []) {
  const now = new Date();
  const address = `${getBaseUrl()}/${view.route}/${claimId}`;
  const file = await makeLetter(sent, said, { address, subject: askerOf(request), documentUrl: request.documentUrl, now, before: letterOn(media), closed });
  // The date on the letter is the date on the claim.
  // The words of a PDF stay in the PDF. Its claim says which file it is, so two letters are two claims.
  const which = sent.file !== undefined ? { statement: `${named(view.words.asked, askerOf(request))}. PDF ${file.digestMultibase}` } : {};
  return { answering: { claimId, evidence: [file] }, claim: { effectiveDate: now.toISOString(), ...which } };
}
/** Names for the graph, from an asker with trust. */
const graphNames = (hold: string | null, author: string, subjectName: string | null | undefined) => !hold && { name: author, subjectName };

// POST /api/testimonial-requests/:token/answers : turns what a person wrote into the view's
// claim. createClaim, next in line, signs and saves it like every other claim.
export async function prepareAnswer(req: AuthRequest, res: Response, next: NextFunction): Promise<any> {
  const request = await requestFor(req.params.token);
  const view = viewNamed(request?.view);
  if (!request || !view) return res.status(404).json({ error: 'This link isn’t working. Ask for a new one.' });
  if (isExpired(request)) return res.status(410).json({ error: 'This link has expired. Ask for a new one.' });

  const { videoUrl, about } = req.body || {};
  const signerKeyHash = keyHash(req.headers[KEY_HEADER]);
  if (!signerKeyHash) return res.status(400).json({ error: 'A key is required' });
  const exposure = askedExposure(req.body);
  if (!exposure) return res.status(400).json({ error: 'exposure is PUBLIC or PRIVATE' });
  const hidden = exposure !== 'PUBLIC';

  // The same send, tried again after its reply was lost.
  const saved = await prisma.requestAnswer.findFirst({ where: { signerKeyHash, addsTo: null } });
  if (saved && hidden && !(await greyClaim(saved.claimId))) return res.status(409).json({ error: GONE_OUT });
  if (saved) return res.json({ success: true, claim: { id: saved.claimId } });

  // They signed what their page showed; the asker may have put their link right since.
  if (about !== undefined && about !== request.subjectUri) {
    return res.status(409).json({ changed: true, error: 'The link above has changed. Check it, then sign.' });
  }
  const video = isUpload(videoUrl, hidden) ? videoUrl : null;
  if (hidden && videoUrl && !video) return res.status(400).json({ error: `Upload the video with exposure ${exposure}, like the claim it is for.` });
  const said = readAnswer(view, req.body, !!video, await documentOn(view, request));
  if ('error' in said) return res.status('changed' in said ? 409 : 400).json(said);

  // Its author signs the letter that was put here for them: it stays where it is, and becomes theirs.
  const there = view.letter && req.body.file !== undefined ? await unsignedOn(request) : null;
  const corrects = there && there.file === req.body.file && (await inside.claim.findUnique({ where: { id: there.claimId } }));
  if (corrects && hidden) return res.status(409).json({ error: GONE_OUT });
  const letter = view.letter ? await letterFor(view, request, req.body, said, corrects ? corrects.id : await nextClaimId(exposure), hidden) : null;
  const hold = corrects ? await holdOn(corrects.id) : await holdForAnswer(request);
  req.answering = { requestId: request.id, signerKeyHash, hold, exposure, ...letter?.answering, ...(corrects ? { corrects, takesOver: true } : {}) };
  req.body = {
    subject: request.subjectUri,
    ...said,
    ...graphNames(hold, said.author, request.subjectName),
    ...(video && { videoUrl: video }),
    ...(corrects && corrects.sourceURI && { sourceURI: corrects.sourceURI }),
    ...letter?.claim,
  };
  return next();
}

// POST /api/testimonial-requests/:token/unsigned { by, link, date } : the PDF the asker put here is
// a letter somebody has signed by hand. It gets its page now, which says that they have not signed
// it here; they still can, with the asker's link (prepareAnswer). LinkedClaims docs: the author is
// the source of a claim, and somebody else can make it.
export async function prepareUnsigned(req: AuthRequest, res: Response, next: NextFunction): Promise<any> {
  const request = await requestFor(req.params.token);
  const view = viewNamed(request?.view);
  const key = keyHash(req.headers[KEY_HEADER]);
  if (!request || !view?.letter || !key || request.ownerKeyHash !== key) return res.status(404).json({ error: 'Not found' });
  const document = await documentOn(view, request);
  if (document?.kind !== 'pdf') return res.status(400).json({ field: 'document', error: 'Add the PDF first' });
  const there = await unsignedOn(request);
  if (there) return res.json({ success: true, claim: { id: there.claimId } });

  const by = typedName(req.body?.by);
  if (!by) return res.status(400).json({ field: 'by', error: 'Write who signed it' });
  const link = req.body.link ? await webLink(req.body.link) : null;
  if (req.body.link && !link) return res.status(400).json({ field: 'link', error: view.words.linkWrong });
  const date = req.body.date ? new Date(`${req.body.date}T00:00:00Z`) : null;
  if (date && (isNaN(date.getTime()) || date > new Date())) return res.status(400).json({ field: 'date', error: 'Choose the date on the letter' });

  const letter = await letterFor(view, request, { file: document.digest, signedBefore: true }, { author: by }, await nextClaimId(), false);
  req.answering = { requestId: request.id, signerKeyHash: key, hold: await holdForAnswer(request), unsignedBy: by, ...letter.answering };
  req.body = {
    subject: request.subjectUri,
    claim: view.claim,
    // Whoever puts it here knows it from its author.
    howKnown: 'SECOND_HAND',
    author: by,
    ...(link && { sourceURI: link }),
    ...letter.claim,
    ...(date && { effectiveDate: date.toISOString() }),
  };
  return next();
}

// POST /api/claims/:id/vouch { words, name } : somebody says how they know that the author a
// letter names signed it. A claim about the claim, theirs to take down.
export async function prepareVouch(req: AuthRequest, res: Response, next: NextFunction): Promise<any> {
  const id = isPieceId(req.params.id) ? Number(req.params.id) : 0;
  const [claim, answer] = await Promise.all([inside.claim.findUnique({ where: { id } }), prisma.requestAnswer.findUnique({ where: { claimId: id } })]);
  if (!claim || !answer || answer.addsTo || !unsignedBy(claim)) return res.status(404).json({ error: 'Not found' });
  const signerKeyHash = keyHash(req.headers[KEY_HEADER]);
  if (!signerKeyHash) return res.status(400).json({ error: 'A key is required' });
  const saved = await prisma.requestAnswer.findFirst({ where: { addsTo: id, signerKeyHash } });
  if (saved) return res.json({ success: true, claim: { id: saved.claimId } });

  const words = typeof req.body?.words === 'string' ? req.body.words.trim() : '';
  if (!words) return res.status(400).json({ field: 'words', error: 'Write how you know' });
  if (words.length > MAX_VOUCH) return res.status(400).json({ field: 'words', error: `Up to ${MAX_VOUCH} letters` });
  const author = typedName(req.body?.name);
  if (!author) return res.status(400).json({ field: 'name', error: 'Write your name' });
  req.answering = { requestId: answer.requestId, signerKeyHash, addsTo: id, vouches: true, hold: (await holdOn(id)) ? 'added-to-held-answer' : null };
  req.body = { subject: claimUri(id), claim: VOUCH, statement: words, author, howKnown: 'FIRST_HAND' };
  return next();
}
const MAX_VOUCH = 600;

// POST /internal/claims : this server says something itself, read on a public page. From our own
// machines, with the internal key (lib/internalOnly).
export async function prepareServerClaim(req: AuthRequest, res: Response, next: NextFunction): Promise<any> {
  const { subject, claim, object, statement, sourceURI, effectiveDate } = req.body || {};
  if (typeof sourceURI !== 'string' || !/^https:\/\//.test(sourceURI)) return res.status(400).json({ error: 'sourceURI is the page it was read on' });
  if (typeof statement !== 'string' || !statement.trim()) return res.status(400).json({ error: 'statement is required' });
  req.asServer = true;
  req.user = undefined;
  req.body = { subject: await webLink(subject), claim, object, statement: statement.trim(), sourceURI, effectiveDate, howKnown: 'WEB_DOCUMENT' };
  return next();
}

/** The answer whose signer holds the key sent with this call, and its claim. */
async function ownAnswer(req: Request) {
  const id = isPieceId(req.params.id) ? Number(req.params.id) : 0;
  const signerKeyHash = keyHash(req.headers[KEY_HEADER]);
  const answer = id && signerKeyHash ? await prisma.requestAnswer.findFirst({ where: { claimId: id, addsTo: null, signerKeyHash } }) : null;
  const db = answer && (await databaseFor(req, id));
  const claim = db && (await db.claim.findUnique({ where: { id } }));
  return claim ? { answer, claim, db, exposure: claim.exposure ?? ('PUBLIC' as Exposure) } : null;
}
/** A file of ours, uploaded for a claim of this kind. */
const isUpload = (url: unknown, hidden: boolean): url is string => typeof url === 'string' && (hidden ? isClosed(url) : isOwnMediaUrl(url));
const NOT_SIGNER = 'Only the person who signed this can add to it';

/** Why a claim is held out of public listings, or null. */
async function holdOn(claimId: number): Promise<string | null> {
  const [held] = await prisma.$queryRaw<{ reason: string }[]>`SELECT reason FROM claim_holds WHERE claim_id = ${claimId}`;
  return held?.reason ?? null;
}

// POST /api/claims/:id/correction { words, name, stars } : a signer puts their own answer right.
// A claim is never changed under its signature: the one that was there goes, and the corrected
// one is signed in its place, at the same address (LinkedClaims spec: a signer may change or
// revoke a claim). What others have since said about it, they said about the words as they were,
// so from then on those stand.
export async function prepareCorrection(req: AuthRequest, res: Response, next: NextFunction): Promise<any> {
  const own = await ownAnswer(req);
  if (!own) return res.status(403).json({ error: 'Only the person who signed this can change it' });
  const { answer, claim, db, exposure } = own;
  if (!isPrivate(claim) && askedExposure(req.body) !== 'PUBLIC') return res.status(409).json({ error: GONE_OUT });
  const [request, media, hold, responses] = await Promise.all([
    prisma.testimonialRequest.findUnique({ where: { id: answer!.requestId } }),
    db.image.findMany({ where: { claimId: claim.id } }),
    holdOn(claim.id),
    prisma.claim.count({ where: { subject: { in: addressesOf(claim) } } }),
  ]);
  const view = viewNamed(request?.view);
  if (!view) return res.status(404).json({ error: 'Not found' });
  if (responses) return res.status(409).json({ error: 'Someone has responded to these words, so they can’t change.' });
  const said = readAnswer(view, req.body, media.some(isVideo), await documentOn(view, request));
  if ('error' in said) return res.status('changed' in said ? 409 : 400).json(said);
  const letter = view.letter ? await letterFor(view, request!, req.body, said, claim.id, isPrivate(claim), media) : null;

  req.answering = { requestId: answer!.requestId, signerKeyHash: answer!.signerKeyHash, hold, exposure, corrects: claim, ...letter?.answering };
  req.body = {
    subject: claim.subject,
    sourceURI: claim.sourceURI ?? signerUri(claim.id),
    ...said,
    ...graphNames(hold, said.author, request!.subjectName),
    ...letter?.claim,
  };
  return next();
}
/** Every address other claims use for this one. */
const addressesOf = ({ id, claimAddress }: { id: number; claimAddress: string | null }): string[] =>
  [claimUri(id), `${getBaseUrl()}/api/claim/${id}`, `${getBaseUrl()}/api/claims/${id}`, claimAddress ?? ''].filter(Boolean);

// POST /api/claims/:id/email-code { email } : sends a signer a code. The address goes to the
// mail server and nowhere else.
export async function sendEmailCode(req: Request, res: Response): Promise<any> {
  if (!canSendCodes()) return res.status(404).json({ error: 'Not found' });
  const own = await ownAnswer(req);
  if (!own) return res.status(403).json({ error: NOT_SIGNER });
  const to = emailAddress(req.body?.email);
  if (!to) return res.status(400).json({ field: 'email', error: 'Enter an email address' });
  switch (await sendCode(own.claim.id, to)) {
    case 'sent':
      return res.json({ success: true, domain: to.domain });
    case 'too-many':
      return res.status(429).json({ field: 'email', error: 'Too many codes for now. Try again in an hour.' });
    default:
      return res.status(400).json({ field: 'email', error: 'That didn’t send. Check the address and try again.' });
  }
}

// POST /api/claims/:id/additions : what a signer adds to their answer after sending. The answer
// itself is signed and stays as it is.
//   { videoUrl }     evidence on the claim
//   { drawnName }    evidence on the claim: their name in their own hand, as an SVG path
//   { link }         a claim by the signer: this link is me
//   { signIn }       a claim that the signer is the account the server just saw sign in
//   { email, code }  a claim by this server: the code it sent to an address at that domain came back
export async function prepareAddition(req: AuthRequest, res: Response, next: NextFunction): Promise<any> {
  const own = await ownAnswer(req);
  if (!own) return res.status(403).json({ error: NOT_SIGNER });
  const { answer, claim, db, exposure } = own;
  // It is as public as the answer it goes on.
  const asked = askedExposure(req.body);
  if (!asked) return res.status(400).json({ error: 'exposure is PUBLIC or PRIVATE' });
  if (asked !== 'PUBLIC' && !isPrivate(claim)) return res.status(409).json({ error: 'What you add to a public claim is public too. Nothing was added.' });
  const { videoUrl, drawnName, link, signIn, email, code } = req.body || {};
  // The address stays out of everything after this line, the log included.
  req.body = {};

  if (videoUrl !== undefined) {
    if (!isUpload(videoUrl, isPrivate(claim))) return res.status(400).json({ error: 'That video didn’t upload' });
    await attachVideo(claim.id, videoUrl, '');
    return res.json({ success: true });
  }
  if (drawnName !== undefined) {
    const picture = await inkPicture(drawnName);
    if (!picture) return res.status(400).json({ error: 'Draw your name first' });
    await attachDrawnName(claim.id, picture, isPrivate(claim));
    return res.json({ success: true });
  }

  const signer = claim.sourceURI ?? signerUri(claim.id);
  let says: { claim: string; object: string; sourceURI: string; aspect?: string; author?: string };
  if (email !== undefined) {
    const from = canSendCodes() ? emailAddress(email) : null;
    if (!from) return res.status(400).json({ field: 'email', error: 'Enter an email address' });
    const checked = await checkCode(claim.id, from, code);
    if (checked === 'wrong') return res.status(400).json({ field: 'code', error: 'That is not the code' });
    if (checked === 'over') return res.status(400).json({ field: 'code', error: 'That code no longer works. Send a new one.', over: true });
    says = { ...EMAIL_CLAIM, object: `https://${from.domain}`, sourceURI: getBaseUrl() };
  } else {
    let object: string | null;
    if (signIn) {
      if (!req.user?.id || !SIGN_INS[req.user.via ?? '']) return res.status(401).json({ error: 'Not signed in' });
      object = await userIssuerDid(Number(req.user.id));
    } else {
      object = await webLink(link);
      if (!object) return res.status(400).json({ field: 'link', error: 'Enter a link, like linkedin.com/in/you' });
    }
    says = { claim: 'SAME_AS', object, sourceURI: signer, author: claim.author ?? undefined };
  }
  // The same thing added twice is there once, and an answer takes one link and one email.
  const added = await additionsTo(claim.id, db);
  if (added.some((c) => c.claim === says.claim && c.object === says.object)) return res.json({ success: true });
  if (!signIn && added.some((c) => c.claim === says.claim && c.howKnown === 'FIRST_HAND')) {
    return res.status(409).json({ error: email !== undefined ? 'An email is already on it' : 'A link is already on it' });
  }

  req.answering = {
    requestId: answer!.requestId,
    signerKeyHash: answer!.signerKeyHash,
    addsTo: claim.id,
    exposure,
    hold: (await holdOn(claim.id)) ? 'added-to-held-answer' : null,
    sawSignIn: !!signIn,
    sawEmailCode: email !== undefined,
  };
  req.body = { subject: signer, howKnown: 'FIRST_HAND', ...says };
  return next();
}
