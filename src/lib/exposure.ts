// Who sees a claim or a node that is not public. Everyone is told that it is there (the grey shapes
// below); a private claim is read in full by its signer, and nobody owns a private node yet.
// What everyone else gets is in lib/shown.ts, and holds for every reader that does not come here.

import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import type { NextFunction, Request, Response } from 'express';
import type { Claim, Exposure, Node, PrismaClient } from '@prisma/client';
import { AuthRequest, optionalToken } from './auth';
import { getVerifiedClientIssuer } from './clientAuth';
import { inside, opened, prisma, privateClaimsAbout, privateClaimsBy } from './prisma';
import { claimUri, KEY_HEADER, keyHash } from './requests';
import { requireSecret } from './secrets';
import { GREY_NAME, nodeUriOf } from './shown';
import { userIssuerAliases } from './userIdentity';

const LEVELS: Exposure[] = ['PUBLIC', 'PRIVATE'];
/** The level a request asks for, or null when there is no such level. */
export function askedExposure(body: any): Exposure | null {
  const asked = body?.exposure;
  return asked === undefined || asked === null || asked === '' ? 'PUBLIC' : LEVELS.includes(asked) ? asked : null;
}
/** A public row has no level on it (lib/shown.ts). */
export const isPrivate = (row: { exposure?: Exposure | null } | null | undefined): boolean => !!row?.exposure && row.exposure !== 'PUBLIC';

/** For routes that make public claims only: asked for a private one, they make none. */
export function publicOnly(req: Request, res: Response, next: NextFunction): any {
  return askedExposure(req.body) === 'PUBLIC' ? next() : res.status(400).json({ success: false, error: 'This makes public claims only. Send a private one to /api/claims.' });
}

// ── The signer ───────────────────────────────────────────────────────────────

/** Whether whoever sent this signed the claim: signed in as them, as the app that made it, or with the signer's key. */
export async function isSigner(req: AuthRequest, claim: { id: number; issuerId: string | null }): Promise<boolean> {
  const issuers = [...(req.user?.id ? await userIssuerAliases(Number(req.user.id)) : []), await getVerifiedClientIssuer(req)];
  if (claim.issuerId && issuers.includes(claim.issuerId)) return true;
  const signerKeyHash = keyHash(req.headers[KEY_HEADER]);
  return !!signerKeyHash && !!(await prisma.requestAnswer.findFirst({ where: { claimId: claim.id, signerKeyHash }, select: { claimId: true } }));
}

/** The database as whoever sent this may read it: everyone's view, and claim `id` in full when they signed it. */
export async function databaseFor(req: AuthRequest, id: number): Promise<PrismaClient> {
  const claim = Number.isInteger(id) && id > 0 ? await opened([id]).claim.findUnique({ where: { id }, select: { id: true, issuerId: true, exposure: true } }) : null;
  if (!claim || !(await isSigner(req, claim))) return prisma;
  if (!isPrivate(claim)) return opened([id]);
  // What a signer added to a private claim is private with it.
  const added = await prisma.requestAnswer.findMany({ where: { addsTo: id }, select: { claimId: true } });
  return opened([id, ...added.map((a) => a.claimId)]);
}

const withheldClaim = async (id: number): Promise<Exposure | null> =>
  Number.isInteger(id) && id > 0 ? (await opened([id]).claim.findUnique({ where: { id }, select: { exposure: true } }))?.exposure ?? null : null;

/** The private claims of a signed-in person, by every name they have signed with, and the database with those in it. */
export async function ownPrivateClaims(issuers: string[], take: number): Promise<{ claims: Claim[]; db: PrismaClient }> {
  const ids = await privateClaimsBy(issuers);
  if (!ids.length) return { claims: [], db: prisma };
  const db = opened(ids);
  return { claims: await db.claim.findMany({ where: { id: { in: ids } }, orderBy: { createdAt: 'desc' }, take }), db };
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
        if (claim && ((await isSigner(req, claim)) || opensFiles(req.query.token, id))) return next();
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
/** The database for whoever holds such an address, else as everyone sees it. */
export function databaseForFiles(req: Request): PrismaClient {
  const claimId = req.query.token ? opensFiles(req.query.token) : null;
  return claimId ? opened([claimId]) : prisma;
}

// ── A new private claim ──────────────────────────────────────────────────────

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
  const ends = [claim.subject, claim.object, claim.sourceURI, claim.issuerId].filter((uri): uri is string => !!uri);
  return !(await inside.node.findFirst({ where: { nodeUri: { in: [...ends, ...ends.map(nodeUriOf)] }, exposure: { not: 'PUBLIC' } }, select: { id: true } }));
}

// ── In the graph ─────────────────────────────────────────────────────────────

type Ends = Pick<Claim, 'subject' | 'object'>;
export type GreyNode = Omit<Node, 'id'> & { id: string };

/** A private claim's place in the graph. It has no row there, so whatever copies the graph does not have it. */
const place = (claimId: number): string => `claim-${claimId}`;
/** The private claim at a place, or 0. */
export const claimAt = (typed: string): number => Number(/^claim-(\d{1,9})$/.exec(typed)?.[1] ?? 0);

const greyNode = (claimId: number): GreyNode => ({
  id: place(claimId), nodeUri: claimUri(claimId), name: GREY_NAME, entType: 'CLAIM', descrip: '', image: null, thumbnail: null, claimId, editedAt: null, editedBy: null, exposure: 'PRIVATE',
});
/** From a private claim to a public node. Which end of the claim that is stays unsaid. */
const greyEdge = (claimId: number, endNode: { id: number }) => ({
  id: `${place(claimId)}-${endNode.id}`, startNodeId: place(claimId), endNodeId: endNode.id, label: '', thumbnail: null, claimId, exposure: 'PRIVATE' as Exposure,
});

/** The public nodes a claim connects: the ones the graph has from public claims. */
async function publicEnds(claim: Ends): Promise<Node[]> {
  const uris = [claim.subject, claim.object].filter((uri): uri is string => !!uri).map(nodeUriOf);
  return prisma.node.findMany({ where: { nodeUri: { in: uris } }, orderBy: { id: 'asc' } });
}

/** What everyone gets of a private claim: that it is there, and the public nodes it connects. Null when there is no such private claim. */
export async function greyClaim(id: number): Promise<{ claim: { id: number; exposure: Exposure }; connects: Node[] } | null> {
  const exposure = await withheldClaim(id);
  const claim = exposure && (await opened([id]).claim.findUnique({ where: { id }, select: { subject: true, object: true } }));
  return claim ? { claim: { id, exposure }, connects: await publicEnds(claim) } : null;
}

/** The same as a node of the graph, with its edges. */
export async function greyClaimNode(id: number) {
  const grey = await greyClaim(id);
  return grey && { ...greyNode(id), edgesFrom: grey.connects.map((endNode) => ({ ...greyEdge(id, endNode), startNode: greyNode(id), endNode })), edgesTo: [] };
}

/** Nodes of the graph, with the private claims that touch them. */
export async function withPrivateClaims<N extends { id: number; nodeUri: string; exposure?: Exposure; edgesTo: any[] }>(nodes: N[], limit: number): Promise<N[]> {
  const open = nodes.filter((n) => !isPrivate(n));
  const ids = open.length ? await privateClaimsAbout(open.map((n) => n.nodeUri)) : [];
  if (!ids.length) return nodes;
  const claims = await opened(ids).claim.findMany({ where: { id: { in: ids } }, select: { id: true, subject: true, object: true }, orderBy: { id: 'asc' } });
  const about = (node: N) => claims.filter((c) => [c.subject, c.object].some((uri) => uri && nodeUriOf(uri) === node.nodeUri)).slice(0, limit);
  return nodes.map((node) => {
    if (!open.includes(node)) return node;
    const { edgesTo, ...itself } = node;
    return { ...node, edgesTo: [...edgesTo, ...about(node).map((c) => ({ ...greyEdge(c.id, node), startNode: greyNode(c.id), endNode: bare(itself) }))] };
  });
}
/** A node without its edges, as the edges of the graph carry it. */
const bare = ({ edgesFrom, isAttested, ...node }: any) => node;
