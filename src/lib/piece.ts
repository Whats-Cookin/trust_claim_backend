// A finished piece: one answer, as the pages, the pictures and the link previews show it.
// Everything here is read from the saved claims. Nothing says more than they do.

import type { Claim } from '@prisma/client';
import { passFor } from './exposure';
import { inside, prisma } from './prisma';
import type { Crop } from '../views';
import { isSharedMail } from './emailCodes';
import { isDrawnName, isLetter, isPhotoOrVideo, isVideo, knownStill, videoStill } from './media';
import { day, Letter, letterOf } from './letter/letter';
import { claimUri, shortLink, signerUri } from './requests';
import { serverDid } from './userIdentity';
import { endInWords, GREY_NAME } from './shown';
import { getBaseUrl } from './validators';
import { savedAs, viewNamed } from '../views';

export interface Piece {
  id: number;
  /** The page the QR code and every share open. */
  address: string;
  /** The claim's own address. */
  record: string;
  /** The view it belongs to; null for a claim that came another way. */
  view: string | null;
  /** What its request is saved as (src/views). */
  savedAs: string | null;
  words: string;
  stars: number | null;
  /** As the signer typed it. */
  name: string;
  /** A link the signer gave, or one that came with a letter its author has yet to sign. */
  link: string | null;
  linkFrom: 'signer' | 'letter' | null;
  /** Only sign-ins the server saw the signer make. */
  signIns: { with: string; link: string | null }[];
  /** Where a code emailed to the signer came back from: the part after the @, never the address.
   *  shared: anyone can have an address there, so it says nothing about an organization. */
  emails: { domain: string; shared: boolean; when: string }[];
  /** Their name in their own hand. */
  drawnName: string | null;
  on: { name: string; link: string };
  when: string;
  /** When this server signed it. The date on a letter that came as a PDF can be older. */
  signed: string;
  video: { url: string; still: string; seconds: number | null; ratio: number | null; crop?: Crop } | null;
  photo: string | null;
  /** When it is a letter: the letter, and its PDF. */
  letter: Letter | null;
  /** Its author signed it elsewhere and not here. */
  unsigned: boolean;
  /** Who says that the author signed it, and how they know. */
  vouches: { id: number; name: string; words: string; when: string; record: string; signedInWith: { with: string; link: string | null } | null }[];
  /** What public pages say about whoever wrote it, each with the page it was read on. */
  facts: { words: string; page: string; record: string; read: string }[];
  picture: string;
  /** Changes when something is added or corrected, so no copy of a picture goes stale. */
  version: number;
}

/** Sign-ins that show an account elsewhere. An email and password here shows nothing. */
export const SIGN_INS: Record<string, string> = {
  'google-oauth': 'Google',
  'bluesky-oauth': 'Bluesky',
  'github-oauth': 'GitHub',
  'linkedin-oauth': 'LinkedIn',
  'ethereum-signature': 'Wallet',
};

const witnessOf = (claim: Claim): { via?: string; actor?: string; unsignedBy?: string } | null => {
  try {
    return JSON.parse(claim.proof ?? '').witness ?? null;
  } catch {
    return null;
  }
};
/** The author a letter names who has not signed it here, or null. */
export const unsignedBy = (claim: Claim): string | null => witnessOf(claim)?.unsignedBy ?? null;
/** The same without the name, which the claim does not say when its author's node is private. */
const isUnsigned = async (id: number): Promise<boolean> => {
  const claim = await inside.claim.findUnique({ where: { id } });
  return !!claim && !!unsignedBy(claim);
};
/** Claim type of somebody saying that a letter's author signed it. */
export const VOUCH = 'VALIDATES';

/** The sign-in this server witnessed when the claim was made, from its signed proof. */
function witnessedSignIn(claim: Claim): Piece['signIns'][number] | null {
  if (!claim.issuerId) return null;
  const witness = witnessOf(claim);
  const provider = witness?.via ? SIGN_INS[witness.via] : undefined;
  if (!provider || witness?.actor !== claim.issuerId) return null;
  return { with: provider, link: claim.issuerId.startsWith('did:plc:') ? `https://bsky.app/profile/${claim.issuerId}` : null };
}

// A new video's still takes a few seconds to make. The page waits a little for it, not for long.
const STILL_WAIT_MS = 5000;
const within = <T>(ms: number, work: Promise<T>): Promise<T | null> =>
  Promise.race([work.catch(() => null), new Promise<null>((done) => setTimeout(() => done(null), ms))]);

/** The claim this server makes when a code it emailed to a signer comes back (api/requestViews). */
export const EMAIL_CLAIM = { claim: 'HAS_ACCOUNT', aspect: 'email' };
function emailShown(claim: Claim): Piece['emails'][number] | null {
  if (claim.claim !== EMAIL_CLAIM.claim || claim.aspect !== EMAIL_CLAIM.aspect || claim.issuerId !== serverDid() || !claim.object) return null;
  const domain = new URL(claim.object).hostname;
  return { domain, shared: isSharedMail(domain), when: day(claim.effectiveDate ?? claim.createdAt) };
}

const isWeb = (uri: string | null | undefined): uri is string => !!uri && /^https?:\/\//i.test(uri);
const isAccount = (uri: string) => /\/users?\/\d+$/.test(uri);

/** What the signer of an answer added to it. */
export async function additionsTo(answerId: number, db = prisma): Promise<Claim[]> {
  const rows = await prisma.requestAnswer.findMany({ where: { addsTo: answerId }, select: { claimId: true } });
  return rows.length ? db.claim.findMany({ where: { id: { in: rows.map((r) => r.claimId) } }, orderBy: { id: 'asc' } }) : [];
}

const MAX_FACTS = 6;
/** What this server read about a person on public pages (POST /internal/claims). */
async function factsAbout(link: string | null): Promise<Piece['facts']> {
  if (!link) return [];
  const rows = await prisma.claim.findMany({ where: { subject: link, issuerId: serverDid(), howKnown: 'WEB_DOCUMENT' }, orderBy: { id: 'asc' }, take: MAX_FACTS });
  return rows.flatMap((c) => (c.statement && isWeb(c.sourceURI) ? { words: c.statement, page: c.sourceURI, record: claimUri(c.id), read: day(c.createdAt) } : []));
}

/** `db`: whose view of it (lib/exposure.ts). */
export async function loadPiece(id: number, db = prisma): Promise<Piece | null> {
  const [claim, answer] = await Promise.all([
    db.claim.findUnique({ where: { id }, include: { edges: { include: { endNode: true } } } }),
    prisma.requestAnswer.findUnique({ where: { claimId: id }, include: { request: true } }),
  ]);
  if (!claim || answer?.addsTo) return null;
  const [allAdded, media] = await Promise.all([
    answer ? additionsTo(id, db) : [],
    db.image.findMany({ where: { claimId: id }, orderBy: { id: 'desc' } }),
  ]);
  // What its own signer added, and what others said about it.
  const added = allAdded.filter((c) => c.claim !== VOUCH);
  const vouches = allAdded.filter((c) => c.claim === VOUCH);
  const nodeName = (label: string) => claim.edges.find((e) => e.label === label)?.endNode?.name?.trim() || null;

  const greyed = (uri: string | null) => !!uri && endInWords(uri) === GREY_NAME;
  const givenLink = added.filter((c) => c.claim === 'SAME_AS' && c.howKnown !== 'VERIFIED_LOGIN' && isWeb(c.object) && !greyed(c.object)).pop()?.object ?? null;
  const source = isWeb(claim.sourceURI) && !greyed(claim.sourceURI) && claim.sourceURI !== signerUri(id) && !isAccount(claim.sourceURI) ? claim.sourceURI : null;
  const video = media.find(isVideo);
  const photo = media.find((m) => !isVideo(m) && isPhotoOrVideo(m));
  const letter = media.find(isLetter);
  const still = video ? knownStill(video) ?? (await within(STILL_WAIT_MS, videoStill(video))) : null;
  const asked = viewNamed(answer?.request.view);
  const view = asked?.route ?? null;
  const signedAt = Math.floor(claim.createdAt.getTime() / 1000);
  const version = signedAt + Math.max(0, ...media.map((m) => m.id)) + Math.max(0, ...allAdded.map((c) => c.id));

  return {
    id,
    address: view ? `${getBaseUrl()}/${view}/${id}` : claimUri(id),
    record: claimUri(id),
    view,
    savedAs: asked && savedAs(asked),
    words: claim.statement ?? '',
    stars: claim.stars || null,
    name: claim.author?.trim() || nodeName('source') || (greyed(claim.sourceURI) ? GREY_NAME : source ? shortLink(source) : ''),
    link: givenLink ?? source,
    linkFrom: givenLink ? 'signer' : source ? 'letter' : null,
    signIns: [...new Map([claim, ...added].flatMap((c) => witnessedSignIn(c) ?? []).map((s) => [s.with, s])).values()],
    emails: [...new Map(added.flatMap((c) => emailShown(c) ?? []).map((e) => [e.domain, e])).values()],
    drawnName: media.find(isDrawnName)?.url ?? null,
    on: { name: (greyed(claim.subject) ? GREY_NAME : answer?.request.subjectName) || nodeName('subject') || shortLink(claim.subject), link: claim.subject },
    when: day(claim.effectiveDate ?? claim.createdAt),
    signed: day(claim.createdAt),
    video: video
      ? {
          url: video.url,
          still: `/api/claims/${id}/still.jpg?v=${video.id}`,
          seconds: still?.seconds ?? null,
          ratio: still ? still.width / still.height : null,
        }
      : null,
    photo: photo ? `/api/images/${photo.id}` : null,
    letter: letter ? await letterOf(id, letter, db === prisma ? null : await passFor(letter)) : null,
    unsigned: await isUnsigned(id),
    vouches: vouches.map((c) => ({ id: c.id, name: c.author ?? '', words: c.statement ?? '', when: day(c.effectiveDate ?? c.createdAt), record: claimUri(c.id), signedInWith: witnessedSignIn(c) })),
    facts: letter ? await factsAbout(givenLink ?? source) : [],
    picture: `/api/claims/${id}/picture.png?v=${version}`,
    version,
  };
}
