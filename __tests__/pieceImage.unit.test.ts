// The card in a link's preview holds whatever somebody wrote.
jest.mock('../src/lib/prisma', () => ({ prisma: { image: { findMany: jest.fn(async () => []) } } }));
import sharp from 'sharp';
import { piecePost } from '../src/lib/pieceImage';
import { endorsement } from '../src/views/endorsement';

const piece: any = { id: 7, address: 'https://example.org/claims/7', words: '', stars: null, name: 'Grace Hopper', link: null, signIns: [], emails: [], drawnName: null, on: { name: 'Ada Lovelace', link: 'https://example.org/ada' }, when: '1 May 2026', video: null, photo: null, letter: null };

it.each([
  ['no words', {}],
  ['a lot of words', { words: 'She was easy to guide, and showed initiative. '.repeat(40), stars: 5, link: 'https://example.org/grace' }],
  ['many short lines', { words: 'Thank you\n'.repeat(60) }],
  ['everything a signer can add', { words: 'أتقدم بجزيل الشكر والتقدير '.repeat(30), stars: 5, link: 'https://example.org/grace', signIns: [{ with: 'Google' }, { with: 'Bluesky' }], emails: [{ domain: 'example.org', shared: false }], name: 'Grace Brewster Murray Hopper '.repeat(3), on: { name: 'The Royal Society of Very Long Names '.repeat(3), link: 'https://example.org' } }],
])('fits %s', async (_, more) => {
  const { width, height } = await sharp(await piecePost({ ...piece, ...more }, endorsement.look)).metadata();
  expect([width, height]).toEqual([1200, 630]);
}, 20000);
