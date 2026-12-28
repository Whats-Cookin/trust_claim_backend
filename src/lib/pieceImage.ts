// The pictures: a finished piece to download, and what a post or a message shows for each page.
// Text is laid out by Pango (through sharp), so any script wraps and falls back to a system font.

import fs from 'fs';
import path from 'path';
import sharp from 'sharp';
import type { OverlayOptions } from 'sharp';
import type { Crop, Look, RequestView } from '../views';
import { prisma } from './prisma';
import { pageFile } from './letter/documents';
import { isLetter, isPhotoOrVideo, isVideo, videoStill } from './media';
import { Piece } from './piece';
import { qrSvg } from './qr';
import { shortLink } from './requests';

const ASSETS = path.join(process.cwd(), 'assets');
const FONT = {
  ui: { family: 'Public Sans', file: path.join(ASSETS, 'fonts', 'PublicSans.ttf') },
  prose: { family: 'Literata Italic', file: path.join(ASSETS, 'fonts', 'Literata-Italic.ttf') },
  display: { family: 'Fraunces SemiBold', file: path.join(ASSETS, 'fonts', 'Fraunces.ttf') },
};
const INK = '#1a1a1a';
const GRAY = '#666666';
/** For a claim that came another way than through a view. */
const PLAIN: Pick<Look, 'panel'> = { panel: '#dff2f9' };
const LOGO = fs.readFileSync(path.join(ASSETS, 'logo.svg'));

const markup = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const cut = (s: string, max: number) => (s.length <= max ? s : s.slice(0, s.lastIndexOf(' ', max - 1) > max / 2 ? s.lastIndexOf(' ', max - 1) : max - 1) + '…');

interface Block { data: Buffer; width: number; height: number }

async function text(marked: string, font: keyof typeof FONT, size: number, width: number, leading = 0): Promise<Block> {
  const { family, file } = FONT[font];
  const { data, info } = await sharp({
    text: { text: marked, font: `${family} ${size}`, fontfile: file, width: Math.round(width), rgba: true, wrap: 'word-char', dpi: 72, spacing: leading },
  }).png().toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height };
}
const ink = (s: string, color: string, bold = false) => `<span foreground="${color}"${bold ? ' weight="bold"' : ''}>${markup(s)}</span>`;
const svg = (width: number, height: number, body: string) =>
  Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${body}</svg>`);

/** As on the page: the stars given, the rest of the five, and the number. */
const starsOf = (n: number) => `${ink('★'.repeat(n), '#ffc107')}${ink('★'.repeat(5 - n), '#dcdcd8')} <span foreground="${GRAY}" weight="bold" size="79%">${n}.0</span>`;

/** The signer's drawn name at a set height. */
async function drawnName(url: string, maxWidth: number, height: number): Promise<Block | null> {
  const reply = await fetch(url).catch(() => null);
  if (!reply?.ok) return null;
  const { data, info } = await sharp(Buffer.from(await reply.arrayBuffer())).resize({ width: Math.round(maxWidth), height: Math.round(height), fit: 'inside' }).png().toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height };
}

/** What the server saw for itself, in the page's own words (requestPath/PieceView.tsx). */
const proofLines = (piece: Piece): string[] => [
  ...(piece.signIns.length ? [`Signed in with ${piece.signIns.map((s) => s.with).join(' and ')}`] : []),
  ...piece.emails.map((e) => (e.shared ? `${e.domain} email` : `Email at ${e.domain}`)),
];

/** The white card: words, who, when, and the QR code. `s` scales the page's own sizes. */
async function card(piece: Piece, width: number, s: number, maxWords: number): Promise<Block> {
  const padX = Math.round(26 * s);
  const padTop = Math.round(24 * s);
  const padBottom = Math.round(24 * s);
  const qrSize = Math.round(118 * s);
  const inner = width - 2 * padX;
  const words = piece.words && cut(piece.words, maxWords);
  // Short words sit beside the code; long ones take the whole width, with the code below them.
  const beside = words.length <= 150;
  const column = beside ? inner - qrSize - Math.round(18 * s) : inner;
  const footColumn = inner - qrSize - Math.round(18 * s);

  const quoteSize = words.length > 420 ? 16 : 20;
  const stars = piece.stars ? await text(starsOf(piece.stars), 'ui', 19 * s, column) : null;
  const quote = words ? await text(ink(`“${words}”`, INK), 'prose', quoteSize * s, column, Math.round(6 * s)) : null;
  const hand = piece.drawnName ? await drawnName(piece.drawnName, footColumn, 58 * s) : null;
  const room = beside && words ? inner : footColumn;
  const small = [...(piece.link ? [cut(shortLink(piece.link), 60)] : []), ...proofLines(piece), piece.when];
  const who = [
    ...(hand ? [hand] : []),
    await text(`${ink(piece.name || piece.on.name, INK, true)}${piece.name && piece.name !== piece.on.name ? ink(` on ${piece.on.name}`, GRAY) : ''}`, 'ui', 17 * s, room),
    ...(await Promise.all(small.map((line) => text(ink(line, GRAY), 'ui', 14 * s, room)))),
  ];

  const gap = Math.round(9 * s);
  const layers: OverlayOptions[] = [];
  let y = padTop;
  for (const block of [stars, quote]) {
    if (!block) continue;
    layers.push({ input: block.data, left: padX, top: y });
    y += block.height + Math.round(20 * s);
  }
  // As on the page: after the words, who said them stands beside the code when that fits, else under it.
  const besideTop = padTop - Math.round(4 * s);
  if (who.some((block) => block.width > footColumn)) y = Math.max(y, besideTop + qrSize + gap);
  const qrTop = beside ? besideTop : y;
  for (const block of who) {
    layers.push({ input: block.data, left: padX, top: y });
    y += block.height + gap;
  }
  y -= gap;
  const height = Math.max(y, qrTop + qrSize) + padBottom;
  layers.push({
    input: await sharp(Buffer.from(qrSvg(piece.address))).resize(qrSize).png().toBuffer(),
    left: width - padX - qrSize + Math.round(8 * s),
    top: qrTop,
  });
  const data = await sharp(svg(width, height, `<rect width="${width}" height="${height}" rx="${4 * s}" fill="#fff"/>`)).composite(layers).png().toBuffer();
  return { data, width, height };
}

const shadow = (x: number, y: number, w: number, h: number, W: number, H: number): OverlayOptions => ({
  input: svg(W, H, `<defs><filter id="b" x="-20%" y="-20%" width="140%" height="150%"><feGaussianBlur stdDeviation="17"/></filter></defs><rect x="${x}" y="${y + 10}" width="${w}" height="${h}" rx="6" fill="#0f1117" opacity=".22" filter="url(#b)"/>`),
  left: 0,
  top: 0,
});

// Centered, a little above the middle, as the pages cut it.
const USUAL: Crop = { x: 50, y: 30, zoom: 1, originX: 50, originY: 50 };

/** A still or photo filling w by h. */
async function fill(source: Buffer, w: number, h: number, crop: Crop = USUAL): Promise<Buffer> {
  const upright = await sharp(source).rotate().toBuffer({ resolveWithObject: true });
  const scale = Math.max(w / upright.info.width, h / upright.info.height);
  const [W, H] = [Math.ceil(upright.info.width * scale), Math.ceil(upright.info.height * scale)];
  const [seenW, seenH] = [Math.floor(w / crop.zoom), Math.floor(h / crop.zoom)];
  const left = ((W - w) * crop.x) / 100 + ((w - seenW) * crop.originX) / 100;
  const top = ((H - h) * crop.y) / 100 + ((h - seenH) * crop.originY) / 100;
  return sharp(upright.data)
    .resize(W, H, { fit: 'fill' })
    .extract({ left: Math.floor(left), top: Math.floor(top), width: seenW, height: seenH })
    .toBuffer()
    .then((seen) => sharp(seen).resize(w, h, { fit: 'fill' }).png().toBuffer());
}

/** The still of a piece's video, or its photo. */
async function stillOf(piece: Piece): Promise<Buffer | null> {
  const media = await prisma.image.findMany({ where: { claimId: piece.id }, orderBy: { id: 'desc' } });
  const video = media.find(isVideo);
  if (video) {
    const still = await videoStill(video);
    return still ? fs.readFileSync(still.file) : null;
  }
  const photo = media.find(isPhotoOrVideo);
  if (!photo) return null;
  if (photo.url.startsWith('data:')) return Buffer.from(photo.url.split(',')[1] ?? '', 'base64');
  const reply = await fetch(photo.url).catch(() => null);
  return reply?.ok ? Buffer.from(await reply.arrayBuffer()) : null;
}

/** The first page of a letter. */
async function letterPage(piece: Piece): Promise<Buffer | null> {
  const letter = (await prisma.image.findMany({ where: { claimId: piece.id }, orderBy: { id: 'desc' } })).find(isLetter);
  const file = letter && (await pageFile(letter.url, 1));
  return file ? fs.readFileSync(file) : null;
}

const playMark = (x: number, y: number, r: number) =>
  `<circle cx="${x}" cy="${y}" r="${r}" fill="#000" fill-opacity=".62"/><circle cx="${x}" cy="${y}" r="${r * 0.86}" fill="none" stroke="#fff" stroke-width="${r * 0.08}"/><path d="M${x - r * 0.26} ${y - r * 0.4}v${r * 0.8}l${r * 0.68} ${-r * 0.4}z" fill="#fff"/>`;

/** The finished piece as a picture to keep. */
export async function piecePicture(piece: Piece, look = PLAIN): Promise<Buffer> {
  const page = piece.letter && (await letterPage(piece));
  if (page) return sharp(page).png().toBuffer();
  const W = 1080;
  const still = await stillOf(piece);
  const margin = still ? 48 : 60;
  const face = await card(piece, W - 2 * margin, 1.9, 1200);
  let photoHeight = 0;
  const layers: OverlayOptions[] = [];
  if (still) {
    const { width = 16, height = 9 } = await sharp(still).rotate().toBuffer().then((b) => sharp(b).metadata());
    photoHeight = Math.round(Math.min(1250, Math.max(607, (W * height) / width)));
    layers.push({ input: await fill(still, W, photoHeight), left: 0, top: 0 });
  }
  const top = still ? photoHeight - 90 : margin;
  const H = top + face.height + margin;
  layers.push(shadow(margin, top, face.width, face.height, W, H), { input: face.data, left: margin, top });
  return sharp({ create: { width: W, height: H, channels: 3, background: look.panel } }).composite(layers).png({ compressionLevel: 9 }).toBuffer();
}

const POST = { width: 1200, height: 630 };
/** The card no taller than this: the same words, set smaller until they fit. */
async function cardWithin(tallest: number, piece: Piece, width: number, s: number, maxWords: number): Promise<Block> {
  let face = await card(piece, width, s, maxWords);
  for (const smaller of [0.88, 0.77, 0.67, 0.58]) {
    if (face.height <= tallest) return face;
    face = await card(piece, width, s * smaller, maxWords);
  }
  if (face.height <= tallest) return face;
  const { data, info } = await sharp(face.data).resize({ height: tallest }).png().toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height };
}
const asPost = (layers: OverlayOptions[], background: string) =>
  sharp({ create: { ...POST, channels: 3, background } }).composite(layers).jpeg({ quality: 86 }).toBuffer();

/** What a post shows for a finished piece. */
export async function piecePost(piece: Piece, look: Look): Promise<Buffer> {
  const { width: W, height: H } = POST;
  const page = piece.letter && (await letterPage(piece));
  if (page) return letterPost(page, `Recommendation letter for ${piece.on.name}`, [piece.name, piece.when], look);
  const still = await stillOf(piece);
  const cardWidth = still ? 610 : 960;
  const face = await cardWithin(H - 40, piece, cardWidth, still ? 1.35 : 1.75, still ? 190 : 230);
  const left = still ? W - face.width - 40 : Math.round((W - face.width) / 2);
  const top = Math.max(20, Math.round((H - face.height) / 2));
  const layers: OverlayOptions[] = [];
  if (still) {
    layers.push({ input: await fill(still, 640, H), left: 0, top: 0 });
    if (piece.video) layers.push({ input: svg(W, H, playMark(86, 86, 46)), left: 0, top: 0 });
  }
  layers.push(shadow(left, top, face.width, face.height, W, H), { input: face.data, left, top });
  return asPost(layers, look.panel);
}

async function brand(left: number, top: number): Promise<OverlayOptions[]> {
  const word = await text(`${ink('Linked', INK, true)}<span foreground="#00b2e5" weight="bold">Trust</span>`, 'ui', 30, 300);
  return [
    { input: await sharp(LOGO).resize(54).png().toBuffer(), left, top },
    { input: word.data, left: left + 68, top: top + Math.round((54 - word.height) / 2) },
  ];
}

/** A letter: its first page on the desk, and who it is for. */
async function letterPost(page: Buffer, headline: string, small: string[], look: Look): Promise<Buffer> {
  const { width: W, height: H } = POST;
  const [paperWidth, left, top] = [470, W - 470 - 56, 48];
  const paper = await sharp(page).resize({ width: paperWidth }).extract({ left: 0, top: 0, width: paperWidth, height: H - top }).png().toBuffer();
  const blocks = [
    await text(ink(cut(headline, 90), INK, true), 'ui', 50, left - 56 - 48, 10),
    ...(await Promise.all(small.map((line) => text(ink(cut(line, 60), '#555555'), 'ui', 28, left - 56 - 48)))),
  ];
  const layers: OverlayOptions[] = [shadow(left, top, paperWidth, H, W, H + top + 20), { input: paper, left, top }, ...(await brand(56, 56))];
  let y = 200;
  for (const [i, block] of blocks.entries()) {
    layers.push({ input: block.data, left: 56, top: y });
    y += block.height + (i ? 14 : 30);
  }
  return asPost(await inside(layers), look.panel);
}
/** Cuts off what would stand over the lower edge of a post. */
async function inside(layers: OverlayOptions[]): Promise<OverlayOptions[]> {
  return Promise.all(layers.map(async (layer) => {
    const { width = 0, height = 0 } = await sharp(layer.input as Buffer).metadata();
    const seen = Math.min(height, POST.height - (layer.top ?? 0));
    return seen === height ? layer : { ...layer, input: await sharp(layer.input as Buffer).extract({ left: 0, top: 0, width, height: seen }).png().toBuffer() };
  }));
}

/** Text in the gradient of the page's headline. */
async function gradientText(s: string, size: number, width: number): Promise<Block> {
  const shape = await text(ink(s, '#000000'), 'display', size, width);
  const wash = svg(shape.width, shape.height, `<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2=".25"><stop offset="0" stop-color="#00B2E5"/><stop offset="1" stop-color="#667eea"/></linearGradient></defs><rect width="${shape.width}" height="${shape.height}" fill="url(#g)"/>`);
  const data = await sharp(wash).composite([{ input: shape.data, blend: 'dest-in' }]).png().toBuffer();
  return { ...shape, data };
}

/** What a post shows for a view's ask page: its headline beside the example. */
export async function askPost(view: RequestView, example: Piece | null): Promise<Buffer> {
  const { width: W, height: H } = POST;
  const still = example && !example.letter && (await stillOf(example));
  const page = example?.letter && (await letterPage(example));
  const column = still || page ? 560 : 1040;
  // A long word gets a smaller type, never a hyphen.
  const first = await text(ink(view.words.title, INK, true), 'ui', Math.min(70, Math.floor(column / (Math.max(...view.words.title.split(' ').map((w) => w.length)) * 0.62))), column);
  const second = await gradientText(view.words.titleWord, 78, column);
  const line = await text(ink(view.words.line, '#555555'), 'ui', 29, column - 20, 10);
  const layers: OverlayOptions[] = [];
  if (example && still) {
    // As on the page: the picture, and the card over its lower edge.
    const [left, width] = [640, W - 640];
    const face = await card({ ...example, link: null, signIns: [], emails: [], drawnName: null }, width - 56, 1.05, 170);
    const top = H - face.height - 30;
    layers.push({ input: svg(width, H, `<rect width="${width}" height="${H}" fill="${view.look.panel}"/>`), left, top: 0 });
    layers.push({ input: await fill(still, width, top + 56, example.video?.crop), left, top: 0 });
    layers.push(shadow(left + 28, top, face.width, face.height, W, H), { input: face.data, left: left + 28, top });
  }
  if (page) {
    const [left, top] = [W - 470 - 40, 48];
    const paper = await sharp(page).resize({ width: 470 }).extract({ left: 0, top: 0, width: 470, height: H - top }).png().toBuffer();
    layers.push({ input: svg(W - 640, H, `<rect width="${W - 640}" height="${H}" fill="${view.look.panel}"/>`), left: 640, top: 0 }, { input: paper, left, top });
  }
  layers.push(...(await brand(56, 56)));
  let y = 196;
  for (const [block, after] of [[first, 22], [second, 34], [line, 0]] as [Block, number][]) {
    layers.push({ input: block.data, left: 56, top: y });
    y += block.height + after;
  }
  return asPost(layers, view.look.paper);
}

/** What a message shows for a request link: who is asking. */
export async function requestPost(headline: string, effort: string, look: Look): Promise<Buffer> {
  const { width: W, height: H } = POST;
  const words = await text(ink(cut(headline, 110), INK, true), 'ui', 68, 1000, 14);
  const line = await text(ink(effort, '#555555'), 'ui', 32, 1000);
  const block = words.height + 40 + line.height;
  const top = Math.max(150, Math.round((H - block) / 2) + 30);
  return asPost([
    { input: svg(W, H, `<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#00B2E5"/><stop offset="1" stop-color="#667eea"/></linearGradient></defs><rect y="${H - 14}" width="${W}" height="14" fill="url(#g)"/>`), left: 0, top: 0 },
    ...(await brand(80, 64)),
    { input: words.data, left: 80, top },
    { input: line.data, left: 80, top: top + words.height + 40 },
  ], look.paper);
}
