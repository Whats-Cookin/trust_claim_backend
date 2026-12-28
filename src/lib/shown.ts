// What everyone sees of the database. Every read in this server goes through these rules
// (lib/prisma.ts puts them on the client), so a reader written later is under them as well.
//
//  - A claim that is not PUBLIC is not there: no row of it, no file, no edge, no count.
//  - A node that is not PUBLIC is there, greyed: its id, and nothing it says. A claim that names it
//    gives an address of ours in place of its own, and leaves its name out of the words.
//  - What would say it all the same goes with it: another form of its address, a claim that it is the
//    same as something else, a credential about it, a letter to or from it, the published copy of a
//    claim that names it.
//  - Looking anything up by what is withheld finds what an address nobody wrote finds, and takes as long.
//
// Who sees more than this is in lib/exposure.ts.

import crypto from 'crypto';
import { Prisma, PrismaClient } from '@prisma/client';
import { accountFolders, accountForms, accountIn, claimUri, fileUri } from './addresses';
import { getBaseUrl } from './validators';

/** The one word a greyed claim or node has. */
export const GREY_NAME = 'Private';

// ── Files ────────────────────────────────────────────────────────────────────

/** Files of a private claim have no address on the web (lib/closedFiles.ts). This is how theirs start. */
export const CLOSED = 'closed:';
export const isClosed = (url: string): boolean => url.startsWith(CLOSED);

// ── Addresses ────────────────────────────────────────────────────────────────

/** The address a node has for this URI, as the graph pipeline writes it (lib/cleaners.py normalize_uri). */
export function nodeUriOf(uri: string): string {
  const parts = /^([a-z][a-z0-9+.-]*):(?:\/\/([^/?#]*))?([^?#]*)(\?[^#]+)?/i.exec(uri);
  if (parts) {
    const [, scheme, host, path, query = ''] = parts;
    const plain = /^https?$/i.test(scheme) ? path.replace(/;[^/]*$/, '') : path;
    return `${scheme.toLowerCase()}:${host === undefined ? '' : `//${host.toLowerCase()}`}${plain}${query}`;
  }
  const typed = /^((?:[a-z0-9-]+\.)+[a-z]{2,})(\/.*)?$/i.exec(uri);
  return typed ? `https://${typed[1].toLowerCase()}${typed[2] ?? ''}` : uri;
}

/** The address a greyed node has for everyone: the graph, with it in it. */
const GREYED = '/explore/node-';
export const greyUri = (nodeId: number): string => `${getBaseUrl()}${GREYED}${nodeId}`;

/** An end of a claim as words: its address, or that it is private. */
export const endInWords = (uri: string): string => (uri.startsWith(`${getBaseUrl()}${GREYED}`) ? GREY_NAME : uri);

// ── Which nodes are withheld ─────────────────────────────────────────────────

/** A public claim that names withheld nodes: which ones, and whether one of them said it. */
interface Naming {
  nodes: number[];
  by: boolean;
  /** It says that two addresses are one, so each of its ends says who the withheld one is. */
  same: boolean;
  /** What it calls them: the name it was said under, and the one it was asked for. */
  names: string[];
}

/** Claims that two addresses are one: the same person, or an account of theirs (api/identity.ts). */
const SAME = [{ claim: ['SAME_AS', 'same_as', 'HAS_ACCOUNT', 'has_account'] }, { claim: ['RELATED_TO', 'related_to'], aspect: ['relationship:same-as'] }];
export const saysSame = (claim: Row): boolean => SAME.some((kind) => Object.entries(kind).every(([field, values]) => values.includes(claim[field])));

/** The record of a claim on another network, which says everything the claim did when it went out. */
const isRecord = (uri: unknown): uri is string => typeof uri === 'string' && uri.startsWith('at://');
const withoutScheme = (uri: string) => uri.replace(/^https?:\/\//, '');
const inPattern = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');

class Withheld {
  /** Every address of a withheld node, and which one it is of. */
  private byUri = new Map<string, number>();
  private byGreyUri = new Map<string, number>();
  readonly ids = new Set<number>();
  /** Those whose own row says nothing of it: the nodes of credentials about the others. */
  readonly along: number[] = [];
  /** Credentials about them. */
  readonly credentials = new Set<string>();
  /** What the graph calls each. Not what somebody who asks about one calls it: they could have any word left out. */
  private names = new Map<number, Set<string>>();
  private folders: string[] = [];
  /** What has been looked up while this was in use: what claims name, by number, and the records of those that name one, with the claim of each. */
  private claims = new Map<number, Naming | null>();
  private records: Map<string, number> | null = null;
  /** What a query is asked with, written out: two that are alike here ask alike. */
  get asks(): string {
    return (this.written ??= JSON.stringify([...this.byUri, ...this.credentials, ...this.along]));
  }
  private written?: string;

  add(id: number, uris: string[]): void {
    this.ids.add(id);
    this.byGreyUri.set(greyUri(id), id);
    for (const uri of uris) {
      if (!this.byUri.has(uri)) this.byUri.set(uri, id);
      this.folders.push(...accountFolders(uri));
    }
  }
  call(id: number | undefined, name: string | null | undefined): void {
    if (id === undefined || !name || name.trim().length < 2) return;
    this.names.set(id, (this.names.get(id) ?? new Set()).add(name.trim()));
  }
  get uris(): string[] {
    return [...this.byUri.keys()];
  }
  /** The withheld node this is an address of. */
  node(uri: unknown): number | undefined {
    if (typeof uri !== 'string' || !this.ids.size) return undefined;
    return this.byUri.get(uri) ?? this.byUri.get(nodeUriOf(uri));
  }
  /** The withheld node this is the greyed address of. */
  greyed(uri: unknown): number | undefined {
    return typeof uri === 'string' ? this.byGreyUri.get(uri) : undefined;
  }
  /** Whether everyone may be told of this address. */
  hides(uri: unknown): boolean {
    return this.node(uri) !== undefined || this.claimOf(uri) !== undefined;
  }
  /** Whether the address of a file says whose it is. */
  inFile(url: unknown): boolean {
    return typeof url === 'string' && this.folders.some((folder) => url.includes(folder));
  }
  /** The claim whose record this is, when the claim names a withheld node. */
  claimOf(uri: unknown): number | undefined {
    return isRecord(uri) ? this.records?.get(uri) : undefined;
  }
  get recordUris(): string[] {
    return [...(this.records?.keys() ?? [])];
  }
  naming(claimId: unknown): Naming | null {
    return (typeof claimId === 'number' && this.claims.get(claimId)) || null;
  }
  /** The first withheld node that anything in this JSON is an address of. */
  within(json: unknown): number | undefined {
    if (typeof json === 'string') return /[:/.]/.test(json) ? this.node(json) : undefined;
    if (!json || typeof json !== 'object') return undefined;
    for (const value of Object.values(json)) {
      const found = this.within(value);
      if (found !== undefined) return found;
    }
    return undefined;
  }

  namingOf(claim: Row): Naming | null {
    const hidden = ENDS.filter((end) => this.node(claim[end]) !== undefined);
    if (!hidden.length) return null;
    const by = hidden.includes('sourceURI') || hidden.includes('issuerId');
    return { nodes: [...new Set(hidden.map((end) => this.node(claim[end])!))], by, same: saysSame(claim), names: by && claim.author ? [claim.author] : [] };
  }
  /** Words, or JSON with words in it, without the names and addresses of the nodes. */
  unnamed<T>(said: T, { nodes, names }: Naming): T {
    const addresses = [...this.byUri].filter(([uri, id]) => nodes.includes(id) && /[:/]/.test(uri)).flatMap(([uri]) => [uri, withoutScheme(uri), withoutScheme(uri).replace(/^www\./, '').replace(/\/$/, '')]);
    const calls = [...new Set([...names, ...nodes.flatMap((id) => [...(this.names.get(id) ?? [])]), ...addresses].map((name) => name.trim()))].filter(Boolean).sort((a, b) => b.length - a.length);
    const pattern = new RegExp(`(?<![\\p{L}\\p{N}])(?:${calls.map(inPattern).join('|')})(?![\\p{L}\\p{N}])`, 'giu');
    const leftOut = (value: any): any => {
      if (typeof value === 'string') return value.replace(pattern, GREY_NAME);
      if (Array.isArray(value)) return value.map(leftOut);
      return value && typeof value === 'object' && !(value instanceof Date) ? Object.fromEntries(Object.entries(value).map(([key, v]) => [key, leftOut(v)])) : value;
    };
    return leftOut(said);
  }

  /** Looks up the records of claims that name a withheld node, or that one of them signed. */
  async learnRecords(everything: PrismaClient): Promise<void> {
    if (this.records) return;
    const signed = this.uris.filter((uri) => uri.startsWith('did:')).map((did) => ({ nodeUri: { startsWith: `at://${did}/` } }));
    const nodes = await everything.node.findMany({
      where: { nodeUri: { startsWith: 'at://' }, claimId: { not: null }, OR: [{ edgesFrom: { some: { endNodeId: { in: [...this.ids] } } } }, ...signed] },
      select: { nodeUri: true, claimId: true },
    });
    this.records = new Map(nodes.map((n) => [n.nodeUri, n.claimId!]));
  }
  /** A claim that is at hand and names none needs no looking up. */
  know(claim: Row): void {
    if (typeof claim.id === 'number' && !this.claims.has(claim.id) && ENDS.every((end) => end in claim) && !this.namingOf(claim)) this.claims.set(claim.id, null);
  }
  /** Looks up which of these claims name a withheld node. */
  async learn(everything: PrismaClient, claimIds: number[]): Promise<void> {
    const ids = [...new Set(claimIds)].filter((id) => !this.claims.has(id));
    if (!ids.length) return;
    const claims = await everything.claim.findMany({ where: { id: { in: ids } }, select: { id: true, subject: true, object: true, sourceURI: true, issuerId: true, author: true, claim: true, aspect: true } });
    const found = new Map(claims.map((claim) => [claim.id, this.namingOf(claim)]));
    // An answer to a request, and a credential taken up, have the name that was typed for them in their words.
    const theirs = { claimId: { in: claims.map((claim) => claim.id).filter((id) => found.get(id)) } };
    if (theirs.claimId.in.length) {
      const [answers, offers] = await Promise.all([
        everything.requestAnswer.findMany({ where: theirs, select: { claimId: true, request: { select: { subjectName: true, subjectUri: true } } } }),
        everything.credentialOffer.findMany({ where: theirs, select: { claimId: true, recipientName: true, subjectUri: true } }),
      ]);
      const typed = [...answers.map((a) => ({ claimId: a.claimId, uri: a.request.subjectUri, name: a.request.subjectName })), ...offers.map((o) => ({ claimId: o.claimId!, uri: o.subjectUri, name: o.recipientName }))];
      for (const { claimId, uri, name } of typed) if (name && this.node(uri) !== undefined) found.get(claimId)!.names.push(name);
    }
    for (const id of ids) this.claims.set(id, found.get(id) ?? null);
  }
}

/** The withheld nodes, with every address and name each has here. */
async function find(everything: PrismaClient): Promise<Withheld> {
  const withheld = new Withheld();
  // Written out, because the index on these is for exactly this condition.
  const nodes = await everything.$queryRaw<{ id: number; nodeUri: string; name: string }[]>`SELECT id, "nodeUri", name FROM "Node" WHERE exposure <> 'PUBLIC'`;
  if (!nodes.length) return withheld;
  for (const { id, nodeUri, name } of nodes) {
    withheld.add(id, [nodeUri, ...accountForms(nodeUri)]);
    withheld.call(id, name);
  }
  // A person here has an address for their account and one they sign with.
  const accounts = nodes.map((n) => accountIn(n.nodeUri)).filter(Boolean);
  const dids = await everything.userDid.findMany({ where: { OR: [{ did: { in: withheld.uris } }, { userId: { in: accounts } }] }, select: { did: true, userId: true } });
  for (const { did, userId } of dids) {
    const page = `${getBaseUrl()}/user/${userId}`;
    withheld.add((withheld.node(page) ?? withheld.node(did))!, [did, ...accountForms(page)]);
  }
  const uris = withheld.uris;
  const [entities, credentials] = await Promise.all([
    everything.uriEntity.findMany({ where: { uri: { in: uris } }, select: { uri: true, name: true } }),
    credentialsWith(everything, uris),
  ]);
  for (const { uri, name } of entities) withheld.call(withheld.node(uri), name);

  // A credential about a withheld node goes with it, and so does its address, which can have the other one in it.
  const about = new Map<string, number>();
  for (const c of credentials) {
    const node = withheld.within([c.credentialSubject, c.issuer, c.sameAs, c.proof]);
    if (node === undefined) continue;
    withheld.credentials.add(c.id);
    for (const uri of [c.id, c.canonicalUri]) if (uri) about.set(uri, node);
  }
  if (!about.size) return withheld;
  const own = { in: [...about.keys()] };
  const [known, drawn] = await Promise.all([
    everything.uriEntity.findMany({ where: { uri: own }, select: { uri: true, entityTable: true } }),
    everything.node.findMany({ where: { nodeUri: own, exposure: 'PUBLIC' }, select: { id: true, nodeUri: true } }),
  ]);
  // Whoever submits a credential chooses its address. A page that is something else stays as it is.
  const tables = new Map(known.map((e) => [e.uri, e.entityTable]));
  const isIts = (uri: string) => (tables.has(uri) ? tables.get(uri) === 'Credential' : !/^https?:/i.test(uri));
  for (const { id, nodeUri } of drawn.filter((n) => isIts(n.nodeUri))) {
    withheld.add(id, [nodeUri]);
    withheld.along.push(id);
  }
  for (const [uri, node] of about) if (isIts(uri)) withheld.add(node, [uri]);
  return withheld;
}

type CredentialRow = { id: string; canonicalUri: string | null; issuer: unknown; credentialSubject: unknown; sameAs: unknown; proof: unknown };
/** Reading through them takes a while, with their pictures in them, so it is done again when one has changed. */
const readThrough = new WeakMap<PrismaClient, { of: string; found: Promise<CredentialRow[]> }>();
/** Credentials with one of these addresses anywhere in them. A first sieve: the caller compares the addresses. */
async function credentialsWith(everything: PrismaClient, uris: string[]): Promise<CredentialRow[]> {
  const { _count, _max } = await everything.credential.aggregate({ _count: true, _max: { updatedAt: true } });
  const of = JSON.stringify([_count, _max.updatedAt, uris]);
  const known = readThrough.get(everything);
  if (known?.of === of) return known.found;
  const patterns = uris.filter((uri) => /[:/]/.test(uri)).map((uri) => `%${JSON.stringify(withoutScheme(uri)).slice(1, -1).replace(/[\\%_]/g, '\\$&')}%`);
  const found = (async () => everything.$queryRaw<CredentialRow[]>`
    SELECT id, canonical_uri AS "canonicalUri", issuer, "credentialSubject", "sameAs", proof FROM "Credential"
    WHERE concat_ws(' ', issuer, "credentialSubject", "sameAs", proof) ILIKE ANY(${patterns})`)();
  readThrough.set(everything, { of, found });
  found.catch(() => readThrough.delete(everything));
  return found;
}

// One page reads many rows, so what is withheld is asked for once a second and not once a row.
const KEPT_MS = 1000;
const kept = new WeakMap<PrismaClient, { at: number; found: Promise<Withheld> }>();
/** The last answer, whenever that was. Only to ask the database with while the next one comes (shown). */
const before = new WeakMap<PrismaClient, Withheld>();
export function withheldNodes(everything: PrismaClient): Promise<Withheld> {
  const known = kept.get(everything);
  if (known && Date.now() - known.at < KEPT_MS) return known.found;
  const found = find(everything);
  kept.set(everything, { at: Date.now(), found });
  found.then((withheld) => before.set(everything, withheld), () => kept.delete(everything));
  return found;
}

// ── What a query may ask for ─────────────────────────────────────────────────

type Row = Record<string, any>;
interface Seen {
  withheld: Withheld;
  /** Private claims this reader may read in full. */
  opened: number[];
  /** Private nodes keep their address: for this server's own checks. */
  ends: boolean;
}

const MODELS = new Map(Prisma.dmmf.datamodel.models.map((m) => [m.name as string, new Map(m.fields.map((f) => [f.name, f]))]));
/** The fields of a claim that hold the address of a node. */
const ENDS = ['subject', 'object', 'sourceURI', 'issuerId'];
/** The fields that are looked up by the address of a node. */
const ADDRESSES: Record<string, string[]> = { Claim: ENDS, Node: ['nodeUri'], UriEntity: ['uri'] };
/** The fields of a claim and of its own node that can say what is withheld: nothing that names a withheld node is found by them. */
const WORDS: Record<string, string[]> = { Claim: ['statement', 'claimAddress'], Node: ['descrip'] };
/** What the rules have to know of a row to be able to apply. */
const NEEDED: Record<string, string[]> = { Claim: ['id', 'exposure', 'claim', 'aspect', ...ENDS], Node: ['id', 'exposure', 'claimId'], Edge: ['id', 'startNodeId', 'endNodeId', 'claimId'], Image: ['id', 'claimId', 'owner', 'metadata', 'url'], UriEntity: ['uri'] };

const all = (...conditions: (Row | undefined)[]): Row => {
  const real = conditions.filter((c): c is Row => !!c && Object.keys(c).length > 0);
  return real.length > 1 ? { AND: real } : real[0] ?? {};
};

/** The rows of a model that are there at all. */
function rule(model: string, seen: Seen): Row | undefined {
  const { withheld, opened, ends } = seen;
  const uris = ends ? [] : withheld.uris;
  switch (model) {
    case 'Claim':
      return opened.length ? { OR: [{ exposure: 'PUBLIC' }, { id: { in: opened } }] } : { exposure: 'PUBLIC' };
    case 'Edge':
      return { claim: { exposure: 'PUBLIC' } };
    case 'Image':
      return opened.length ? { OR: [{ NOT: { url: { startsWith: CLOSED } } }, { claimId: { in: opened } }] } : { NOT: { url: { startsWith: CLOSED } } };
    case 'UriEntity':
      return uris.length ? { uri: { notIn: uris } } : undefined;
    case 'Credential':
      return uris.length ? { id: { notIn: [...uris, ...withheld.credentials] }, OR: [{ canonicalUri: null }, { canonicalUri: { notIn: uris } }] } : undefined;
    default:
      return undefined;
  }
}

/** Every field a condition is about. */
function fieldsIn(where: unknown): string[] {
  if (Array.isArray(where)) return where.flatMap(fieldsIn);
  return Object.entries((where ?? {}) as Row).flatMap(([key, value]) => (['AND', 'OR', 'NOT'].includes(key) ? fieldsIn(value) : value === undefined ? [] : [key]));
}

/** A condition with the rule of its model on it, and on every model it reaches into. */
function scoped(model: string, where: Row | undefined, seen: Seen): Row {
  // By its number a withheld node is found, greyed. By anything it says, it is not.
  const byContent = model === 'Node' && !seen.ends && fieldsIn(where).some((field) => field !== 'id');
  const { along } = seen.withheld;
  return all(where && guarded(model, where, seen), byContent ? { exposure: 'PUBLIC', ...(along.length && { id: { notIn: along } }) } : undefined, rule(model, seen));
}

function guarded(model: string, where: any, seen: Seen): any {
  if (Array.isArray(where)) return where.map((w) => guarded(model, w, seen));
  if (!where || typeof where !== 'object') return where;
  const fields = MODELS.get(model);
  const hides = !seen.ends && seen.withheld.ids.size > 0;
  const out: Row = {};
  const also: Row[] = [];
  for (const [key, value] of Object.entries(where as Row)) {
    const field = fields?.get(key);
    if (['AND', 'OR', 'NOT'].includes(key)) {
      out[key] = guarded(model, value, seen);
    } else if (field?.kind === 'object' && value && typeof value === 'object') {
      const inner = (w: Row) => scoped(field.type, w, seen);
      const steps = field.isList ? ['some', 'none'] : ['is'];
      const stepped = field.isList || 'is' in value || 'isNot' in value;
      out[key] = stepped ? Object.fromEntries(Object.entries(value).map(([step, w]) => [step, steps.includes(step) && w ? inner(w as Row) : w])) : inner(value);
    } else if (hides && ADDRESSES[model]?.includes(key)) {
      out[key] = asked(value, seen.withheld);
      if (model === 'Claim' && value && typeof value === 'object' && !('not' in value) && !('notIn' in value)) also.push({ NOT: { OR: seen.withheld.uris.flatMap((uri) => spellings(key, uri)) } });
      if (looksInside(value)) also.push(model === 'Node' ? namesNone(model, seen.withheld) : { [key]: { notIn: seen.withheld.recordUris } });
    } else {
      out[key] = value;
      if (hides && WORDS[model]?.includes(key) && looksFor(value)) also.push(namesNone(model, seen.withheld));
    }
  }
  return also.length ? all(out, ...also) : out;
}

/** Every way a claim can have the address of this node (nodeUriOf), for a search that looks inside addresses. */
function spellings(end: string, uri: string): Row[] {
  const any = { mode: 'insensitive' };
  return [uri, uri.replace(/^https:\/\//, '')].flatMap((u) => [{ [end]: { equals: u, ...any } }, { [end]: { startsWith: `${u}#`, ...any } }, { [end]: { startsWith: `${u};`, ...any } }]);
}

const INSIDE = ['contains', 'startsWith', 'endsWith'];
const looksInside = (value: any): boolean => !!value && typeof value === 'object' && INSIDE.some((way) => value[way]);
/** Whether a condition is about what a text says, and not only whether there is one. */
const looksFor = (value: any): boolean => typeof value === 'string' || looksInside(value) || !!value?.equals || !!value?.in;

/** Claims, or the nodes of claims, that name no withheld node: by the graph, and by address while they are not in it yet. */
function namesNone(model: string, withheld: Withheld): Row {
  const ids = { in: [...withheld.ids] };
  if (model === 'Node') return { OR: [{ claimId: null }, { edgesFrom: { none: { endNodeId: ids } } }] };
  return { AND: [{ edges: { none: { OR: [{ startNodeId: ids }, { endNodeId: ids }] } } }, ...withoutAddress(withheld)] };
}
function withoutAddress(withheld: Withheld): Row[] {
  const addresses = withheld.uris.flatMap((uri) => [uri, withoutScheme(uri)]);
  return ENDS.map((end) => (end === 'subject' ? { subject: { notIn: addresses } } : { OR: [{ [end]: null }, { [end]: { notIn: addresses } }] }));
}
/** Claims that don't say what else a withheld node is. No row of those comes out (isThere), and who counts by the other address counts none. */
function tellsNone(where: Row | undefined, { withheld, ends }: Seen): Row | undefined {
  if (ends || !withheld.ids.size || !fieldsIn(where).some((field) => ENDS.includes(field))) return undefined;
  const others = SAME.map(({ claim, aspect }) => ({ OR: [{ claim: { notIn: claim } }, ...(aspect ? [{ aspect: null }, { aspect: { notIn: aspect } }] : [])] }));
  return { OR: [{ AND: others }, { AND: withoutAddress(withheld) }] };
}

/** Put after a withheld address, it is one that nobody wrote. The database looks for it just as long. */
const NOBODY = crypto.randomBytes(12).toString('hex');
/** The value an address is looked for by: a withheld one as one that nobody wrote. */
function asked(value: any, withheld: Withheld): any {
  const known = (uri: any) => (withheld.hides(uri) ? `${uri}${NOBODY}` : uri);
  if (typeof value === 'string') return known(value);
  if (!value || typeof value !== 'object') return value;
  const ways = Object.entries(value).map(([way, v]) => [way, way === 'in' && Array.isArray(v) ? v.map(known) : way === 'equals' ? known(v) : v]);
  return Object.fromEntries(ways);
}

/** `include` and `select`, with the rules on every list they reach, and what the rules need of each row. */
function reached(model: string, wanted: Row, picks: boolean, seen: Seen): Row {
  const fields = MODELS.get(model);
  const out: Row = {};
  for (const [key, value] of Object.entries(wanted)) {
    const field = fields?.get(key);
    if (!value) {
      out[key] = value;
    } else if (key === '_count') {
      const lists = value === true ? Object.fromEntries([...fields!.values()].filter((f) => f.kind === 'object' && f.isList).map((f) => [f.name, true])) : (value as Row).select;
      out[key] = { select: Object.fromEntries(Object.entries(lists as Row).map(([name, v]) => [name, v && { where: scoped(fields!.get(name)!.type, (v as Row).where, seen) }])) };
    } else if (field?.kind === 'object') {
      const inner = nested(field.type, value === true ? {} : (value as Row), seen);
      const { where } = value as Row;
      // The edges of a claim that is there are there with it.
      if (field.isList) inner.where = model === 'Claim' && key === 'edges' && !seen.opened.length ? all(where && guarded(field.type, where, seen)) : scoped(field.type, where, seen);
      out[key] = Object.keys(inner).length ? inner : true;
    } else {
      out[key] = value;
    }
  }
  if (picks) for (const name of NEEDED[model] ?? []) out[name] = true;
  return out;
}
function nested(model: string, args: Row, seen: Seen): Row {
  return {
    ...args,
    ...(args.include && { include: reached(model, args.include, false, seen) }),
    ...(args.select && { select: reached(model, args.select, true, seen) }),
  };
}

// ── What a row says ──────────────────────────────────────────────────────────

/** A withheld node keeps its id and its exposure. */
const GREY: Row = { name: GREY_NAME, entType: 'UNKNOWN', descrip: '', image: null, thumbnail: null, claimId: null, editedAt: null, editedBy: null };

const put = (row: Row, values: Row) => {
  for (const [key, value] of Object.entries(values)) if (key in row) row[key] = value;
};

/** Whether a row is there at all, by what is in it. A query with a limit or a count has this in its conditions as well (rule). */
function isThere(model: string, row: Row, { withheld, opened, ends }: Seen): boolean {
  switch (model) {
    case 'Claim':
      return opened.includes(row.id) || ((!row.exposure || row.exposure === 'PUBLIC') && (ends || !(withheld.naming(row.id) ?? withheld.namingOf(row))?.same));
    case 'Edge':
      return ends || opened.includes(row.claimId) || !withheld.naming(row.claimId)?.same;
    case 'Image':
      return opened.includes(row.claimId) || (!isClosed(row.url ?? '') && (ends || !withheld.naming(row.claimId)?.same));
    case 'UriEntity':
      return ends || !withheld.hides(row.uri);
    default:
      return true;
  }
}

/** A row as everyone sees it. `select` is what was asked for: the rest was fetched for the rules alone. */
function show(model: string, row: any, select: Row | undefined, include: Row | undefined, seen: Seen): any {
  if (Array.isArray(row)) return row.map((r) => show(model, r, select, include, seen)).filter((r) => r !== null);
  if (!row || typeof row !== 'object') return row;
  const { withheld, opened, ends } = seen;
  if (!isThere(model, row, seen)) return null;

  const fields = MODELS.get(model);
  for (const [key, asked] of Object.entries({ ...include, ...select })) {
    const field = fields?.get(key);
    if (asked && field?.kind === 'object' && row[key]) row[key] = show(field.type, row[key], (asked as Row).select, (asked as Row).include, seen);
  }

  if (!ends) {
    if (model === 'Node') showNode(row, seen);
    if (model === 'Edge' && withheld.ids.has(row.startNodeId)) put(row, { claimId: null, thumbnail: null });
    if (model === 'Edge' && withheld.ids.has(row.endNodeId)) put(row, { thumbnail: null });
    if (model === 'Claim' && !opened.includes(row.id)) hideEnds(row, withheld);
    if (model === 'Image' && !opened.includes(row.claimId) && !showFile(row, withheld)) return null;
    if (model === 'UriEntity') for (const picture of ['image', 'thumbnail']) if (withheld.inFile(row[picture])) row[picture] = null;
  }
  // A level is there only when it says something.
  if (row.exposure === 'PUBLIC') delete row.exposure;
  if (select) for (const name of NEEDED[model] ?? []) if (!select[name]) delete row[name];
  return row;
}

/** What a public claim says of a private node: that there is one. */
function hideEnds(row: Row, withheld: Withheld): void {
  // A claim about a claim that names one gives that claim's address here, not its record's.
  for (const end of ENDS) if (withheld.claimOf(row[end])) row[end] = claimUri(withheld.claimOf(row[end])!);
  const naming = withheld.naming(row.id) ?? withheld.namingOf(row);
  if (!naming) return;
  for (const end of ENDS) if (withheld.node(row[end]) !== undefined) row[end] = greyUri(withheld.node(row[end])!);
  // The signature is over the address, the record elsewhere has it, and the author is the name of the node the claim came from.
  put(row, { proof: null, claimAddress: null, statement: withheld.unnamed(row.statement, naming), ...(naming.by && { author: null }) });
}

/** A node that is withheld, or the node of a claim that names one. */
function showNode(row: Row, { withheld, opened }: Seen): void {
  const naming = opened.includes(row.claimId) ? null : withheld.naming(row.claimId);
  if ((row.exposure && row.exposure !== 'PUBLIC') || withheld.ids.has(row.id) || naming?.same) return put(row, { nodeUri: greyUri(row.id), ...GREY, exposure: row.exposure === 'PUBLIC' ? 'PRIVATE' : row.exposure });
  for (const picture of ['image', 'thumbnail']) if (withheld.inFile(row[picture])) row[picture] = null;
  // Its picture is the claim's first file, whatever that is: a letter's has the name in its address. The files themselves are under showFile.
  if (naming) put(row, { descrip: withheld.unnamed(row.descrip, naming), image: null, thumbnail: null, ...(isRecord(row.nodeUri) && { nodeUri: claimUri(row.claimId) }) });
}

/** A file as everyone sees it, or false when it says who a withheld node is: a letter to or from it, its name in its own hand. */
function showFile(row: Row, withheld: Withheld): boolean {
  const naming = withheld.naming(row.claimId);
  const type = row.metadata?.type; // lib/media.ts
  if (naming && (type === 'letter' || (type === 'drawn-name' && naming.by))) return false;
  if (naming) put(row, { metadata: withheld.unnamed(row.metadata, naming) });
  if (withheld.inFile(row.url)) row.url = fileUri(row.id);
  if (withheld.node(row.owner) !== undefined) put(row, { owner: greyUri(withheld.node(row.owner)!) });
  return true;
}

// ── What has to be looked up first ───────────────────────────────────────────

/** Whether a condition can find a claim by the record it is about. */
const reachesRecords = (where: any): boolean =>
  isRecord(where) || (!!where && typeof where === 'object' && !(where instanceof Date) && (looksInside(where) || Object.values(where).some(reachesRecords)));

/** The claim whose ends decide what this row shows, when they are not in it. */
function claimToLearn(model: string, row: Row, withheld: Withheld): number | null {
  if (model === 'Claim') return withheld.namingOf(row) ? row.id ?? null : null; // for the names in its words
  return ['Node', 'Edge', 'Image'].includes(model) ? row.claimId ?? null : null;
}

/** Every row in an answer, with its model. */
function rowsIn(model: string, row: any): [string, Row][] {
  if (Array.isArray(row)) return row.flatMap((r) => rowsIn(model, r));
  if (!row || typeof row !== 'object') return [];
  const lists = [...(MODELS.get(model)?.values() ?? [])].filter((f) => f.kind === 'object' && row[f.name]);
  return [[model, row], ...lists.flatMap((f) => rowsIn(f.type, row[f.name]))];
}

// ── On the client ────────────────────────────────────────────────────────────

const READS = ['findUnique', 'findUniqueOrThrow', 'findFirst', 'findFirstOrThrow', 'findMany', 'count', 'aggregate', 'groupBy'];
const RULED = ['Claim', 'Node', 'Edge', 'Image', 'UriEntity', 'Credential'];
const RULED_TABLES = /\b(?:from|join|using)\s+(?:only\s+)?"?(?:public"?\."?)?(?:Claim|Node|Edge|Image|Credential|uri_entities)\b/i;

/** SQL written by hand is outside the rules, so it can't read what they are about. */
function refuseRaw({ args, query }: { args: any; query: (args: any) => Promise<any> }) {
  const sql = String(args?.sql ?? args?.strings?.join('?') ?? args?.[0] ?? '');
  if (RULED_TABLES.test(sql)) throw new Error('Read claims, nodes, edges, files and entities through prisma.<model>: raw SQL is outside the rules of lib/shown.ts');
  return query(args);
}

// Whether a row is there can be read off the row (isThere), so a read that brings all it is about needs no
// condition for it. That matters: Prisma makes one query of many reads by key only while there is nothing
// else in them, and a condition on the address of files has the database unpack every file kept in a row.
const TELLS_ITSELF = ['Claim', 'Node', 'UriEntity', 'Image'];
/** The key of a read by one key and nothing else, or null. */
function keyIn(model: string, operation: string, args: any): string | null {
  const [[key, value] = ['', null], ...more] = Object.entries(args?.where ?? {});
  return operation === 'findUnique' && !more.length && ['string', 'number'].includes(typeof value) && (TELLS_ITSELF.includes(model) || !RULED.includes(model)) ? key : null;
}
/** A list of files without a limit. */
const isWhole = (model: string, operation: string, args: any): boolean => model === 'Image' && operation === 'findMany' && !['take', 'skip', 'cursor', 'distinct'].some((part) => args?.[part] !== undefined);

/** A greyed node's address, looked up, gives the greyed node. */
function greyEntity(uri: string, nodeId: number): Row {
  const never = new Date(0);
  return { id: 0, uri, entityType: 'UNKNOWN', entityTable: 'Node', entityId: String(nodeId), name: GREY_NAME, image: null, thumbnail: null, createdAt: never, updatedAt: never };
}

export function shown(everything: PrismaClient, { opened = [] as number[], ends = false } = {}): PrismaClient {
  const client = everything.$extends({
    name: 'shown',
    query: {
      $queryRaw: refuseRaw,
      $queryRawUnsafe: refuseRaw,
      $executeRaw: refuseRaw,
      $executeRawUnsafe: refuseRaw,
      $allModels: {
        async $allOperations({ model, operation, args, query }: { model: string; operation: string; args: any; query: (args: any) => Promise<any> }) {
          if (!READS.includes(operation)) {
            const written = await query(args);
            if (written?.exposure === 'PUBLIC') delete written.exposure;
            return written;
          }
          if (!RULED.includes(model) && !args?.include && !args?.select) return query(args);
          const by = keyIn(model, operation, args);
          const ask = async (withheld: Withheld): Promise<any> => {
            const seen: Seen = { withheld, opened, ends };
            const hides = !ends && withheld.ids.size > 0;
            if (hides && reachesRecords(args?.where)) await withheld.learnRecords(everything);
            const one = operation.startsWith('findUnique') || operation.startsWith('findFirst');
            let { where } = args ?? {};
            if (one && model === 'UriEntity' && withheld.greyed(where?.uri) !== undefined) return greyEntity(where.uri, withheld.greyed(where.uri)!);
            if (one && model === 'Node' && withheld.greyed(where?.nodeUri) !== undefined) where = { id: withheld.greyed(where.nodeUri) };

            let conditions = by || isWhole(model, operation, args) ? guarded(model, where, seen) : scoped(model, where, seen);
            // A unique read keeps its key at the top, where Prisma looks for it.
            if (!by && operation.startsWith('findUnique')) conditions = { ...where, AND: [conditions] };
            else if (model === 'Claim' && operation !== 'findMany') conditions = all(conditions, tellsNone(where, seen));
            return query({ ...nested(model, args ?? {}, seen), where: conditions });
          };
          // What is withheld is seldom other than at the last look. So the database is asked by that while the
          // next look is under way, and when something has changed, what came goes and is asked for again.
          const last = reachesRecords(args?.where) ? undefined : before.get(everything);
          const [withheld, early] = await Promise.all([withheldNodes(everything), last && ask(last)]);
          const found = last?.asks === withheld.asks ? early : await ask(withheld);
          const seen: Seen = { withheld, opened, ends };
          const hides = !ends && withheld.ids.size > 0;
          if (operation === 'count') return found;
          if (operation === 'aggregate') {
            for (const part of ['_min', '_max']) if (found[part]) show(model, found[part], undefined, undefined, seen);
            return found;
          }
          if (hides) {
            const rows = rowsIn(model, found);
            for (const [of, row] of rows) if (of === 'Claim') withheld.know(row);
            const claims = rows.flatMap(([of, row]) => claimToLearn(of, row, seen.withheld) ?? []);
            const records = rows.some(([of, row]) => (of === 'Claim' ? ENDS.some((end) => isRecord(row[end])) : of === 'UriEntity' && isRecord(row.uri)));
            await Promise.all([withheld.learn(everything, claims), records && withheld.learnRecords(everything)]);
          }
          // Found by what it says, a withheld node is not there (scoped).
          if (by && by !== 'id' && model === 'Node' && !ends && found && (found.exposure !== 'PUBLIC' || withheld.along.includes(found.id)) && withheld.greyed(args.where.nodeUri) === undefined) return null;
          return show(model, found, args?.select, args?.include, seen);
        },
      },
    },
  });
  return client as unknown as PrismaClient;
}
