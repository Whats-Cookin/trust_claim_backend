// What everyone sees of the database. Every read in this server goes through these rules
// (lib/prisma.ts puts them on the client), so a reader written later is under them as well.
//
//  - A claim that is not PUBLIC is not there: no row of it, no file, no edge, no count.
//  - A node that is not PUBLIC is there, greyed: its id, and nothing it says. A claim that names it
//    gives an address of ours in place of its own, and looking anything up by its own finds nothing.
//
// Who sees more than this is in lib/exposure.ts.

import { Prisma, PrismaClient } from '@prisma/client';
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

class Withheld {
  private byUri: Map<string, number>;
  private byGreyUri: Map<string, number>;
  readonly ids: Set<number>;
  constructor(nodes: { id: number; nodeUri: string }[]) {
    this.byUri = new Map(nodes.map((n) => [n.nodeUri, n.id]));
    this.byGreyUri = new Map(nodes.map((n) => [greyUri(n.id), n.id]));
    this.ids = new Set(nodes.map((n) => n.id));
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
}

// One page reads many rows, so what is withheld is asked for once a second and not once a row.
const KEPT_MS = 1000;
const kept = new WeakMap<PrismaClient, { at: number; found: Promise<Withheld> }>();
export function withheldNodes(everything: PrismaClient): Promise<Withheld> {
  const known = kept.get(everything);
  if (known && Date.now() - known.at < KEPT_MS) return known.found;
  const found = everything.node.findMany({ where: { exposure: { not: 'PUBLIC' } }, select: { id: true, nodeUri: true } }).then((nodes) => new Withheld(nodes));
  kept.set(everything, { at: Date.now(), found });
  found.catch(() => kept.delete(everything));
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
/** What the rules have to know of a row to be able to apply. */
const NEEDED: Record<string, string[]> = { Claim: ['id', 'exposure', ...ENDS], Node: ['id', 'exposure'], Edge: ['id', 'startNodeId', 'endNodeId'], UriEntity: ['uri'] };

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
      return uris.length ? { id: { notIn: uris }, OR: [{ canonicalUri: null }, { canonicalUri: { notIn: uris } }] } : undefined;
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
  return all(where && guarded(model, where, seen), byContent ? { exposure: 'PUBLIC' } : undefined, rule(model, seen));
}

function guarded(model: string, where: any, seen: Seen): any {
  if (Array.isArray(where)) return where.map((w) => guarded(model, w, seen));
  if (!where || typeof where !== 'object') return where;
  const fields = MODELS.get(model);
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
    } else if (model === 'Claim' && ENDS.includes(key) && !seen.ends && seen.withheld.ids.size) {
      out[key] = asked(value, seen.withheld);
      if (value && typeof value === 'object' && !('not' in value) && !('notIn' in value)) also.push({ NOT: { OR: seen.withheld.uris.flatMap((uri) => spellings(key, uri)) } });
    } else {
      out[key] = value;
    }
  }
  return also.length ? all(out, ...also) : out;
}

/** Every way a claim can have the address of this node (nodeUriOf), for a search that looks inside addresses. */
function spellings(end: string, uri: string): Row[] {
  const any = { mode: 'insensitive' };
  return [uri, uri.replace(/^https:\/\//, '')].flatMap((u) => [{ [end]: { equals: u, ...any } }, { [end]: { startsWith: `${u}#`, ...any } }, { [end]: { startsWith: `${u};`, ...any } }]);
}

/** The value a claim's end is looked for by, without the addresses of withheld nodes. */
function asked(value: any, withheld: Withheld): any {
  const hidden = (uri: unknown) => withheld.node(uri) !== undefined;
  if (typeof value === 'string') return hidden(value) ? { in: [] } : value;
  if (!value || typeof value !== 'object') return value;
  if (hidden(value.equals)) return { in: [] };
  return Array.isArray(value.in) ? { ...value, in: value.in.filter((uri: unknown) => !hidden(uri)) } : value;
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
      const conditions = field.isList ? scoped(field.type, (value as Row).where, seen) : {};
      if (field.isList) inner.where = conditions;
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

/** A row as everyone sees it. `select` is what was asked for: the rest was fetched for the rules alone. */
function show(model: string, row: any, select: Row | undefined, include: Row | undefined, seen: Seen): any {
  if (Array.isArray(row)) return row.map((r) => show(model, r, select, include, seen)).filter((r) => r !== null);
  if (!row || typeof row !== 'object') return row;
  const { withheld, opened, ends } = seen;
  if (model === 'UriEntity' && !ends && withheld.node(row.uri) !== undefined) return null;

  const fields = MODELS.get(model);
  for (const [key, asked] of Object.entries({ ...include, ...select })) {
    const field = fields?.get(key);
    if (asked && field?.kind === 'object' && row[key]) row[key] = show(field.type, row[key], (asked as Row).select, (asked as Row).include, seen);
  }

  if (!ends) {
    if (model === 'Node' && row.exposure && row.exposure !== 'PUBLIC') put(row, { nodeUri: greyUri(row.id), ...GREY });
    if (model === 'Edge' && withheld.ids.has(row.startNodeId)) put(row, { claimId: null, thumbnail: null });
    if (model === 'Edge' && withheld.ids.has(row.endNodeId)) put(row, { thumbnail: null });
    if (model === 'Claim' && !opened.includes(row.id)) hideEnds(row, withheld);
  }
  // A level is there only when it says something.
  if (row.exposure === 'PUBLIC') delete row.exposure;
  if (select) for (const name of NEEDED[model] ?? []) if (!select[name]) delete row[name];
  return row;
}

/** What a public claim says of a private node: that there is one. */
function hideEnds(row: Row, withheld: Withheld): void {
  const hidden = ENDS.filter((end) => withheld.node(row[end]) !== undefined);
  if (!hidden.length) return;
  for (const end of hidden) row[end] = greyUri(withheld.node(row[end])!);
  // The signature is over the address, and the author is the name of the node the claim came from.
  put(row, { proof: null, ...((hidden.includes('sourceURI') || hidden.includes('issuerId')) && { author: null }) });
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
          const seen: Seen = { withheld: await withheldNodes(everything), opened, ends };
          const one = operation.startsWith('findUnique') || operation.startsWith('findFirst');
          let { where } = args ?? {};
          if (one && model === 'UriEntity' && seen.withheld.greyed(where?.uri) !== undefined) return greyEntity(where.uri, seen.withheld.greyed(where.uri)!);
          if (one && model === 'Node' && seen.withheld.greyed(where?.nodeUri) !== undefined) where = { id: seen.withheld.greyed(where.nodeUri) };

          // A unique read keeps its key at the top, where Prisma looks for it.
          const conditions = operation.startsWith('findUnique') ? { ...where, AND: [scoped(model, where, seen)] } : scoped(model, where, seen);
          const found = await query({ ...nested(model, args ?? {}, seen), where: conditions });
          if (operation === 'count') return found;
          if (operation === 'aggregate') {
            for (const part of ['_min', '_max']) if (found[part]) show(model, found[part], undefined, undefined, seen);
            return found;
          }
          return show(model, found, args?.select, args?.include, seen);
        },
      },
    },
  });
  return client as unknown as PrismaClient;
}
