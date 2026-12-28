// Who sees a claim or a node that is not public. Everyone is told that it is there (the grey shapes
// below); a private claim is read in full by its signer, and nobody owns a private node yet.
// What everyone else gets is in lib/shown.ts, and holds for every reader that does not come here.

import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import type { NextFunction, Request, Response } from 'express';
import type { Claim, Exposure, Node, PrismaClient } from '@prisma/client';
import { AuthRequest, optionalToken } from './auth';
import { getVerifiedClientIssuer } from './clientAuth';
import { claimUri, numberIn } from './addresses';
import { anyWithheld, ClaimKey, inside, opened, prisma, privateClaimsAbout, privateClaimsBy, privateClaimWith, withheldLevel } from './prisma';
import { KEY_HEADER, keyHash } from './requests';
import { requireSecret } from './secrets';
import { GREY_NAME, nodeUriOf } from './shown';
import { getBaseUrl } from './validators';
import { userIssuerAliases } from './userIdentity';

const LEVELS: Exposure[] = ['PUBLIC', 'PRIVATE'];
/** The level a request asks for, or null when there is no such level. */
export function askedExposure(body: any): Exposure | null {
  const asked = body?.exposure;
  return asked === undefined || asked === null || asked === '' ? 'PUBLIC' : LEVELS.includes(asked) ? asked : null;
}
/** A public row has no level on it (lib/shown.ts). */
export const isPrivate = (row: { exposure?: Exposure | null } | null | undefined): boolean => !!row?.exposure && row.exposure !== 'PUBLIC';

/** The old form for claims with pictures has the claim as text in it (api/legacyClaims.ts). */
function claimInForm(body: any): any {
  try {
    return JSON.parse(body?.dto);
  } catch {
    return null; // there is none
  }
}
const unlessPrivate = (said: any[], res: Response, next: NextFunction): any =>
  said.every((part) => askedExposure(part) === 'PUBLIC') ? next() : res.status(400).json({ success: false, error: 'This makes public claims only. Send a private one to /api/claims.' });
/** For what everyone will see: asked to keep it private, it is refused before anything of it is saved. */
export function publicOnly(req: Request, res: Response, next: NextFunction): any {
  return unlessPrivate([req.query, req.body, claimInForm(req.body)], res, next);
}
/** The routes that keep something private, or say themselves why they can't. */
const KEEP = /^\/api\/((v4\/)?claims|claims\/[^/]+\/(correction|additions)|testimonial-requests\/[^/]+\/answers)\/?$/i;
/**
 * In front of every route that saves, so that none passes over the word, one added later neither. A form with
 * a file in it is read by its own route, which asks publicOnly or askedExposure itself.
 */
export function heedExposure(req: Request, res: Response, next: NextFunction): any {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  return unlessPrivate(KEEP.test(req.path) ? [req.query] : [req.query, req.body], res, next);
}
/** What is said to whoever asks for it too late. */
export const GONE_OUT = 'A public claim can’t be made private: it has already gone out.';

// ── The signer ───────────────────────────────────────────────────────────────

interface Sender { issuers: string[]; signerKeyHash: string | null }
/** What a call has in it to say who sent it: a sign-in, an app of ours, or a signer's key. Most reads have nothing. */
async function senderOf(req: AuthRequest): Promise<Sender | null> {
  const issuers = [...(req.user?.id ? await userIssuerAliases(Number(req.user.id)) : []), await getVerifiedClientIssuer(req)].filter((uri): uri is string => !!uri);
  const signerKeyHash = keyHash(req.headers[KEY_HEADER]);
  return issuers.length || signerKeyHash ? { issuers, signerKeyHash } : null;
}
/** Whether whoever sent this signed the claim: signed in as them, as the app that made it, or with the signer's key. */
async function isSigner(sender: Sender | null, claim: { id: number; issuerId: string | null }): Promise<boolean> {
  if (!sender) return false;
  if (claim.issuerId && sender.issuers.includes(claim.issuerId)) return true;
  const { signerKeyHash } = sender;
  return !!signerKeyHash && !!(await prisma.requestAnswer.findFirst({ where: { claimId: claim.id, signerKeyHash }, select: { claimId: true } }));
}

/** The database as whoever sent this may read it: everyone's view, and claim `id` in full when they signed it, with what they added to it. */
export async function databaseFor(req: AuthRequest, id: number): Promise<PrismaClient> {
  const sender = Number.isInteger(id) && id > 0 ? await senderOf(req) : null;
  if (!sender) return prisma;
  const claim = await opened([id]).claim.findUnique({ where: { id }, select: { id: true, issuerId: true } });
  if (!claim || !(await isSigner(sender, claim))) return prisma;
  // Others can have added to it too, who vouch for it. What they said is theirs.
  const parts = await prisma.requestAnswer.findMany({ where: { OR: [{ claimId: id }, { addsTo: id }] }, select: { claimId: true, addsTo: true, signerKeyHash: true } });
  const own = parts.find((part) => part.claimId === id)?.signerKeyHash;
  return opened([id, ...parts.filter((part) => part.addsTo === id && part.signerKeyHash === own).map((part) => part.claimId)]);
}

const withheldClaim = async (id: number): Promise<Exposure | null> => (Number.isInteger(id) && id > 0 ? withheldLevel(id) : null);

/** The private claims of a signed-in person, by every name they have signed with, and the database with those in it. */
export async function ownPrivateClaims(issuers: string[], take: number): Promise<{ claims: Claim[]; db: PrismaClient }> {
  const ids = await privateClaimsBy(issuers);
  if (!ids.length) return { claims: [], db: prisma };
  const db = opened(ids);
  return { claims: await db.claim.findMany({ where: { id: { in: ids } }, orderBy: { createdAt: 'desc' }, take }), db };
}

const answersTo = async (requestId: number, own: boolean): Promise<number[]> =>
  (await prisma.requestAnswer.findMany({ where: { requestId, ...(own && { addsTo: null }) }, select: { claimId: true }, orderBy: { claimId: 'desc' } })).map((a) => a.claimId);
/**
 * The public answers to a request, and the database for whoever asked. They typed the name and the
 * link it is about, so those are not withheld from them. Who answered can be.
 */
export async function publicAnswersTo(requestId: number): Promise<{ ids: number[]; db: PrismaClient }> {
  const all = await answersTo(requestId, true);
  const claims = await inside.claim.findMany({ where: { id: { in: all } }, select: { id: true, object: true, sourceURI: true, issuerId: true }, orderBy: { id: 'desc' } });
  const others = await Promise.all(claims.map((c) => anyWithheld([c.object, c.sourceURI, c.issuerId].filter((uri): uri is string => !!uri))));
  return { ids: claims.map((c) => c.id), db: opened(claims.filter((_, i) => !others[i]).map((c) => c.id)) };
}
/** Numbers of everything private that came back on a request. For this server's own checks. */
export async function privateAnswersTo(requestId: number): Promise<number[]> {
  const all = await answersTo(requestId, false);
  return (await opened(all).claim.findMany({ where: { id: { in: all }, exposure: { not: 'PUBLIC' } }, select: { id: true } })).map((c) => c.id);
}

/** The number of a claim in an address, or 0. */
const idIn = (req: Request): number => {
  const typed = String(req.params.claimId ?? req.params.id ?? '').replace(/\.png$/, '');
  return /^\d{1,9}$/.test(typed) ? Number(typed) : 0;
};

/**
 * For routes about one claim. A private one is answered here for everyone but its signer: it is
 * there, and it is private. A sign-in is only looked at for a private claim, so an old one never
 * stands in the way of a public one.
 */
export function atTheDoor(req: AuthRequest, res: Response, next: NextFunction): void {
  const id = idIn(req);
  (async () => {
    if (!(await withheldClaim(id))) return next();
    res.set('Cache-Control', 'private, no-store').vary('Authorization').vary(KEY_HEADER);
    optionalToken(req, res, () => {
      (async () => {
        const claim = await opened([id]).claim.findUnique({ where: { id }, select: { id: true, issuerId: true } });
        if (claim && ((await isSigner(await senderOf(req), claim)) || opensFiles(req.query.token, id))) return next();
        return res.status(403).json({ success: false, error: GREY_NAME, ...(await greyClaim(id)) });
      })().catch(next);
    });
  })().catch(next);
}

// ── Its files ────────────────────────────────────────────────────────────────

// An <img> or a <video> sends no headers, so what its signer reads carries addresses that open the
// files of that one claim for an hour. The log leaves out what is after token= (src/index.ts).
const FILES = 'claim-files';
export const filePass = (claimId: number): string =>
  `token=${jwt.sign({ type: FILES, claimId }, requireSecret('ACCESS_SECRET'), { expiresIn: '1h' })}`;
export function opensFiles(token: unknown, claimId?: number): number | null {
  try {
    const pass = jwt.verify(String(token), requireSecret('ACCESS_SECRET')) as { type?: string; claimId?: number };
    return pass.type === FILES && pass.claimId && (claimId === undefined || claimId === pass.claimId) ? pass.claimId : null;
  } catch {
    return null;
  }
}
/** What to put after the address of a file for this reader: a pass when everyone's view does not have the file, else nothing. */
export async function passFor(image: { id: number; claimId: number }): Promise<string | null> {
  return (await prisma.image.findUnique({ where: { id: image.id }, select: { id: true } })) ? null : filePass(image.claimId);
}
/** The database for whoever holds such an address, else as everyone sees it. */
export function databaseForFiles(req: Request): PrismaClient {
  const claimId = req.query.token ? opensFiles(req.query.token) : null;
  return claimId ? opened([claimId]) : prisma;
}

// ── A new private claim ──────────────────────────────────────────────────────

/**
 * The private claim that the same signer made of the same words. The database holds one claim of each, at
 * whatever level, so a new one can't be saved beside it. Null for anyone who has not proven to be that signer.
 */
export const ownPrivateClaim = async (issuers: string[], key: ClaimKey) => (key.issuerId && issuers.includes(key.issuerId) ? privateClaimWith(key) : null);

/**
 * A number for a private claim. Not from the table's own series, where the claims before and after
 * it tell when it was made. The pipeline takes the highest claim in the graph for the newest one, so
 * a number from here never goes into an edge.
 */
export async function privateClaimId(): Promise<number> {
  for (;;) {
    const id = crypto.randomInt(500_000_000, 1_000_000_000);
    if (!(await opened([id]).claim.findUnique({ where: { id }, select: { id: true } }))) return id;
  }
}

/** Whether all of a claim can go out on a public network: it is public, and so is what it is about. */
export async function isAllPublic(claim: Pick<Claim, 'subject' | 'object' | 'sourceURI' | 'issuerId'> & { exposure?: Exposure }): Promise<boolean> {
  if (isPrivate(claim)) return false;
  return !(await anyWithheld([claim.subject, claim.object, claim.sourceURI, claim.issuerId].filter((uri): uri is string => !!uri)));
}

// ── In the graph ─────────────────────────────────────────────────────────────
//
// Anyone can make a page of any address, by saying something about it. So a private claim is shown by
// its number only at the nodes that were public when it was signed: who tries an address afterwards
// must not see that claim answer. At a node that became public later, there is one mark for whatever
// private is there, without a number.

type Ends = Pick<Claim, 'id' | 'subject' | 'object' | 'lastUpdatedAt'>;
export type GreyNode = Omit<Node, 'id'> & { id: string };
const ENDS = { id: true, subject: true, object: true, lastUpdatedAt: true, exposure: true } as const;

/** A private claim's place in the graph. It has no row there, so whatever copies the graph does not have it. */
const place = (claimId: number): string => `claim-${claimId}`;
/** The private claim at a place, or 0. */
const claimAt = (typed: string): number => Number(/^claim-(\d{1,9})$/.exec(typed)?.[1] ?? 0);
/** The mark at a node, and the node of a mark, or 0. */
const markOf = (nodeId: number): string => `private-${nodeId}`;
const markedNode = (typed: string): number => Number(/^private-(\d{1,9})$/.exec(typed)?.[1] ?? 0);

const GREY_CLAIM = { name: GREY_NAME, entType: 'CLAIM' as const, descrip: '', image: null, thumbnail: null, editedAt: null, editedBy: null, exposure: 'PRIVATE' as Exposure };
const greyNode = (claimId: number): GreyNode => ({ id: place(claimId), nodeUri: claimUri(claimId), claimId, ...GREY_CLAIM });
const markNode = (nodeId: number): GreyNode => ({ id: markOf(nodeId), nodeUri: `${getBaseUrl()}/explore/node-${nodeId}`, claimId: null, ...GREY_CLAIM });
/** From a private claim to a public node. Which end of the claim that is stays unsaid. */
const greyEdge = (from: GreyNode, endNode: { id: number }) => ({
  id: `${from.id}-${endNode.id}`, startNodeId: from.id, endNodeId: endNode.id, label: '', thumbnail: null, claimId: from.claimId, exposure: 'PRIVATE' as Exposure,
});

/**
 * When this server first had each of these claims. Not createdAt: a claim that came from another
 * network has the date it says it has. A correction is saved anew, and the answer it corrects keeps its date.
 */
async function firstHere(claims: Pick<Claim, 'id' | 'lastUpdatedAt'>[]): Promise<Map<number, Date>> {
  const answers = await prisma.requestAnswer.findMany({ where: { claimId: { in: claims.map((c) => c.id) } }, select: { claimId: true, createdAt: true } });
  const answered = new Map(answers.map((a) => [a.claimId, a.createdAt]));
  return new Map(claims.map((c) => [c.id, answered.get(c.id) ?? c.lastUpdatedAt]));
}

/** When each of these nodes became public: when this server had the first public claim that names it. None does: not in here. */
async function publicSince(nodeIds: number[]): Promise<Map<number, Date>> {
  const ids = { in: nodeIds };
  const [to, from] = await Promise.all([
    prisma.edge.groupBy({ by: ['endNodeId'], where: { endNodeId: ids }, _min: { claimId: true } }),
    prisma.edge.groupBy({ by: ['startNodeId'], where: { startNodeId: ids }, _min: { claimId: true } }),
  ]);
  const firsts = [...to.map((e) => ({ nodeId: e.endNodeId, claimId: e._min.claimId! })), ...from.map((e) => ({ nodeId: e.startNodeId, claimId: e._min.claimId! }))];
  const when = await firstHere(await prisma.claim.findMany({ where: { id: { in: firsts.map((f) => f.claimId) } }, select: { id: true, lastUpdatedAt: true } }));
  const since = new Map<number, Date>();
  for (const { nodeId, claimId } of firsts) {
    const [at, known] = [when.get(claimId), since.get(nodeId)];
    if (at && (!known || at < known)) since.set(nodeId, at);
  }
  return since;
}
const wasPublic = (since: Date | undefined, signed: Date | undefined): boolean => !!since && !!signed && since <= signed;

/** Those of these nodes whose address is made from a private claim's number: its page, or whoever signed it. What hangs on them hangs on it. */
async function ofPrivateClaims(nodes: { nodeUri: string }[]): Promise<Set<string>> {
  const numbered = nodes.map((n) => ({ uri: n.nodeUri, claimId: numberIn(n.nodeUri) })).filter((n) => n.claimId);
  const ids = numbered.map((n) => n.claimId);
  const claims = ids.length ? await opened(ids).claim.findMany({ where: { id: { in: ids }, exposure: { not: 'PUBLIC' } }, select: { id: true } }) : [];
  return new Set(numbered.filter((n) => claims.some((c) => c.id === n.claimId)).map((n) => n.uri));
}

/** The public nodes a private claim connects: those that were public when it was signed. */
async function publicEnds(claim: Ends): Promise<Node[]> {
  const uris = [claim.subject, claim.object].filter((uri): uri is string => !!uri).map(nodeUriOf);
  const nodes = await prisma.node.findMany({ where: { nodeUri: { in: uris } }, orderBy: { id: 'asc' } });
  if (!nodes.length) return [];
  const [since, signed, itsOwn] = await Promise.all([publicSince(nodes.map((n) => n.id)), firstHere([claim]), ofPrivateClaims(nodes)]);
  return nodes.filter((n) => wasPublic(since.get(n.id), signed.get(claim.id)) && !itsOwn.has(n.nodeUri));
}

/** What everyone gets of a private claim: that it is there, and the public nodes it connects. Null when there is no such private claim. */
export async function greyClaim(id: number): Promise<{ claim: { id: number; exposure: Exposure }; connects: Node[] } | null> {
  const exposure = await withheldClaim(id);
  const claim = exposure && (await opened([id]).claim.findUnique({ where: { id }, select: ENDS }));
  // A public one is here because it says what else a private node is: what it connects would say who that is.
  return claim ? { claim: { id, exposure }, connects: isPrivate(claim) ? await publicEnds(claim) : [] } : null;
}

/** The same as a node of the graph, with its edges. */
export async function greyClaimNode(id: number) {
  const grey = await greyClaim(id);
  const itself = greyNode(id);
  return grey && { ...itself, edgesFrom: grey.connects.map((endNode) => ({ ...greyEdge(itself, endNode), startNode: itself, endNode })), edgesTo: [] };
}

/** What is at a place in the graph that no row has: a private claim, or the mark at a node. Undefined for any other address. */
export async function greyPlace(typed: string) {
  if (claimAt(typed)) return greyClaimNode(claimAt(typed));
  const nodeId = markedNode(typed);
  if (!nodeId) return undefined;
  const node = await prisma.node.findUnique({ where: { id: nodeId } });
  const [marked] = node ? await withPrivateClaims([{ ...node, edgesTo: [] as any[] }], 1) : [];
  const edge = marked?.edgesTo.find((e) => e.startNodeId === typed);
  return edge ? { ...edge.startNode, edgesFrom: [edge], edgesTo: [] } : null;
}

/** Nodes of the graph, with the private claims that touch them. A held one doesn't, as in public (shownEdges), unless it is looked at itself. */
export async function withPrivateClaims<N extends { id: number; nodeUri: string; exposure?: Exposure; edgesTo: any[] }>(nodes: N[], limit: number, lookingAt?: number): Promise<N[]> {
  const open = nodes.filter((n) => !isPrivate(n));
  const ids = open.length ? await privateClaimsAbout(open.map((n) => n.nodeUri), lookingAt) : [];
  if (!ids.length) return nodes;
  const [claims, itsOwn] = await Promise.all([opened(ids).claim.findMany({ where: { id: { in: ids } }, select: ENDS, orderBy: { id: 'asc' } }), ofPrivateClaims(open)]);
  const about = new Map(open.filter((n) => !itsOwn.has(n.nodeUri)).map((node) => [node, claims.filter((c) => [c.subject, c.object].some((uri) => uri && nodeUriOf(uri) === node.nodeUri))]));
  const [since, signed] = await Promise.all([publicSince([...about].filter(([, c]) => c.length).map(([node]) => node.id)), firstHere(claims)]);
  return nodes.map((node) => {
    const touching = about.get(node) ?? [];
    if (!touching.length) return node;
    const known = touching.filter((c) => wasPublic(since.get(node.id), signed.get(c.id)));
    const from = [...known.slice(0, limit).map((c) => greyNode(c.id)), ...(known.length < touching.length ? [markNode(node.id)] : [])];
    const { edgesTo, ...itself } = node;
    return { ...node, edgesTo: [...edgesTo, ...from.map((grey) => ({ ...greyEdge(grey, node), startNode: grey, endNode: bare(itself) }))] };
  });
}
/** A node without its edges, as the edges of the graph carry it. */
const bare = ({ edgesFrom, isAttested, ...node }: any) => node;
