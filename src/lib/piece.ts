// A finished piece: one answer, as the pages, the pictures and the link previews show it.
// Everything here is read from the saved claims. Nothing says more than they do.

import type { Claim } from '@prisma/client';
import { prisma } from './prisma';
import type { Crop } from '../views';
import { isVideo, knownStill, videoStill } from './media';
import { claimUri, shortLink, signerUri } from './requests';
import { getBaseUrl } from './validators';

export interface Piece {
  id: number;
  /** The page the QR code and every share open. */
  address: string;
  /** The claim's own address. */
  record: string;
  /** The view it belongs to; null for a claim that came another way. */
  view: string | null;
  words: string;
  stars: number | null;
  /** As the signer typed it. */
  name: string;
  /** A link the signer gave. */
  link: string | null;
  /** Set only when the server saw the signer sign in. */
  signIn: { with: string; link: string | null } | null;
  on: { name: string; link: string };
  when: string;
  video: { url: string; still: string; seconds: number | null; ratio: number | null; crop?: Crop } | null;
  photo: string | null;
  picture: string;
  /** Changes when something is added, so no copy of a picture goes stale. */
  version: number;
}

const SIGN_INS: Record<string, string> = {
  'google-oauth': 'Google',
  'bluesky-oauth': 'Bluesky',
  'github-oauth': 'GitHub',
  'linkedin-oauth': 'LinkedIn',
};

/** The sign-in this server witnessed when the claim was made, from its signed proof. */
function witnessedSignIn(claim: Claim): Piece['signIn'] {
  if (!claim.proof || !claim.issuerId) return null;
  let witness: { via?: string; actor?: string } | undefined;
  try {
    witness = JSON.parse(claim.proof).witness;
  } catch {
    return null;
  }
  const provider = witness?.via ? SIGN_INS[witness.via] : undefined;
  if (!provider || witness?.actor !== claim.issuerId) return null;
  return { with: provider, link: claim.issuerId.startsWith('did:plc:') ? `https://bsky.app/profile/${claim.issuerId}` : null };
}

// A new video's still takes a few seconds to make. The page waits a little for it, not for long.
const STILL_WAIT_MS = 5000;
const within = <T>(ms: number, work: Promise<T>): Promise<T | null> =>
  Promise.race([work.catch(() => null), new Promise<null>((done) => setTimeout(() => done(null), ms))]);

const isWeb = (uri: string | null | undefined): uri is string => !!uri && /^https?:\/\//i.test(uri);
const isAccount = (uri: string) => /\/users?\/\d+$/.test(uri);

/** What the signer of an answer added to it. */
export async function additionsTo(answerId: number): Promise<Claim[]> {
  const rows = await prisma.requestAnswer.findMany({ where: { addsTo: answerId }, select: { claimId: true } });
  return rows.length ? prisma.claim.findMany({ where: { id: { in: rows.map((r) => r.claimId) } }, orderBy: { id: 'asc' } }) : [];
}

export async function loadPiece(id: number): Promise<Piece | null> {
  const [claim, answer] = await Promise.all([
    prisma.claim.findUnique({ where: { id }, include: { edges: { include: { endNode: true } } } }),
    prisma.requestAnswer.findUnique({ where: { claimId: id }, include: { request: true } }),
  ]);
  if (!claim || answer?.addsTo) return null;
  const [added, media] = await Promise.all([
    answer ? additionsTo(id) : [],
    prisma.image.findMany({ where: { claimId: id }, orderBy: { id: 'desc' } }),
  ]);
  const nodeName = (label: string) => claim.edges.find((e) => e.label === label)?.endNode?.name?.trim() || null;

  const givenLink = added.filter((c) => c.howKnown !== 'VERIFIED_LOGIN' && isWeb(c.object)).pop()?.object ?? null;
  const source = isWeb(claim.sourceURI) && claim.sourceURI !== signerUri(id) && !isAccount(claim.sourceURI) ? claim.sourceURI : null;
  const video = media.find(isVideo);
  const photo = media.find((m) => !isVideo(m));
  const still = video ? knownStill(video) ?? (await within(STILL_WAIT_MS, videoStill(video))) : null;
  const view = answer?.request.view ?? null;
  const version = Math.max(0, ...media.map((m) => m.id)) + Math.max(0, ...added.map((c) => c.id));

  return {
    id,
    address: view ? `${getBaseUrl()}/${view}/${id}` : claimUri(id),
    record: claimUri(id),
    view,
    words: claim.statement ?? '',
    stars: claim.stars || null,
    name: claim.author?.trim() || nodeName('source') || (source ? shortLink(source) : ''),
    link: givenLink ?? source,
    signIn: [claim, ...added].map(witnessedSignIn).filter(Boolean).pop() ?? null,
    on: { name: answer?.request.subjectName || nodeName('subject') || shortLink(claim.subject), link: claim.subject },
    when: new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }).format(claim.effectiveDate ?? claim.createdAt),
    video: video
      ? {
          url: video.url,
          still: `/api/claims/${id}/still.jpg?v=${video.id}`,
          seconds: still?.seconds ?? null,
          ratio: still ? still.width / still.height : null,
        }
      : null,
    photo: photo ? `/api/images/${photo.id}` : null,
    picture: `/api/claims/${id}/picture.png?v=${version}`,
    version,
  };
}
