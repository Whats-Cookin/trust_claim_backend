// Nothing private comes out of this server. Saves private claims with a made-up word in every field
// and in every file, makes a node private, and then asks every GET route the app has, as people who
// may not read them. The routes come from the app and the query names from the source, so a route
// added later is asked too.
//
//   npm run test:private      needs the dev database (.env); takes away everything it adds.

const RUN = process.env.LT_PRIVATE_TEST === '1';
if (RUN) {
  require('dotenv/config');
  Object.assign(process.env, { PORT: '0', ATPROTO_INDEX_ENABLED: 'false', LT_TRUST_NEW_FROM: '', INTERNAL_API_KEY: 'a-key-for-this-test-alone' });
  delete process.env.ATPROTO_HANDLE; // nothing goes out on a network from a test
}

jest.mock('morgan', () => Object.assign(() => (_req: any, _res: any, next: () => void) => next(), { token: () => undefined }));

import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import type { AddressInfo } from 'net';
import path from 'path';
import jwt from 'jsonwebtoken';

const { Client } = require('pg');
const live = RUN ? describe : describe.skip;
jest.setTimeout(20 * 60 * 1000);

// Letters only, so that nothing that cleans or cuts text changes it.
const letters = (n: number) => [...crypto.randomBytes(n)].map((b) => 'bcdfghjklmnpqrstvwxz'[b % 20]).join('');
const W = `zq${letters(8)}`;
/** Never saved anywhere: what an answer looks like when there is nothing to find. */
const C = `zq${letters(8)}`;
const word = (field: string) => `${W}${field}`;

const said = {
  subject: `https://example.org/${word('subject')}`,
  object: `https://example.org/${word('object')}`,
  sourceURI: `https://example.org/${word('source')}`,
  claim: word('type'),
  statement: `${word('statement')} said it`,
  aspect: word('aspect'),
  author: word('author'),
  unit: word('unit'),
  name: word('name'),
  subjectName: word('subjectname'),
  amt: 73190417,
  score: 0.7319041,
  confidence: 0.7319042,
  stars: 4,
  effectiveDate: '1973-03-19T07:31:19.041Z',
};
/** What would give any of it away. The date and the numbers are as odd as the words. */
const TELLS = [W, '7319041', '7319042', '73190417', '1973-03-19', 'March 1973', 'Mar 19, 1973', '19/03/1973', '3/19/1973'];
const picture = (tell: string) =>
  Buffer.concat([Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64'), Buffer.from(word(tell))]);

const node = {
  nodeUri: `https://example.org/${word('nodeuri')}`,
  name: word('nodename'),
  descrip: word('nodedescrip'),
  image: `https://example.org/${word('nodeimage')}.png`,
  thumbnail: `https://example.org/${word('nodethumbnail')}.png`,
};
const neighbour = `https://example.org/neighbour-${letters(8)}`;

interface Reply { status: number; type: string; text: string; json: any; headers: string }
type Sent = { method?: string; headers?: Record<string, string>; body?: any };

live('nothing private comes out', () => {
  let app: any;
  let base: string;
  let server: http.Server;
  const db: any = new Client({ connectionString: process.env.DATABASE_URL });
  const one = async (sql: string, values: any[] = []) => (await db.query(sql, values)).rows[0];
  const logged: string[] = [];

  let signer: Record<string, string>;
  let someone: Record<string, string>;
  let users: number[];
  const key = `test-${letters(24)}`;
  const holder = { 'x-lt-request-key': key };
  let token: string;
  let letterToken: string;
  const lan = { 'x-lt-internal-key': 'a-key-for-this-test-alone', 'x-real-ip': '10.0.0.7' };

  /** Private claims: one by a signed-in person, one by whoever holds a key, a letter, and what they added. */
  const ids: Record<string, number> = {};
  const files: number[] = [];
  /** Public ones: the neighbour's, and those that name the private node, with each end, as the author of a letter, and said by this server. */
  const open: Record<string, number> = {};
  const nodes: Record<string, number> = {};

  let calls = 0;
  async function ask(at: string, { method = 'GET', headers = {}, body }: Sent = {}): Promise<Reply> {
    calls += 1;
    const form = body instanceof FormData;
    // Each call from an address of its own, or a limit would answer in place of the route.
    const from = `10.${(calls >> 16) & 255}.${(calls >> 8) & 255}.${calls & 255}`;
    const res = await fetch(`${base}${at}`, {
      method,
      redirect: 'manual',
      headers: { 'x-real-ip': from, ...(body && !form && { 'content-type': 'application/json' }), ...headers },
      body: form ? body : body && JSON.stringify(body),
    });
    const text = Buffer.from(await res.arrayBuffer()).toString('latin1');
    let json: any = null;
    try { json = JSON.parse(Buffer.from(text, 'latin1').toString('utf8')); } catch { /* a page or a picture */ }
    return { status: res.status, type: res.headers.get('content-type') ?? '', text, json, headers: JSON.stringify([...res.headers]) };
  }
  const post = (at: string, body: any, headers: Record<string, string>) => ask(at, { method: 'POST', body, headers });
  async function upload(tell: string, exposure: string, headers: Record<string, string>): Promise<Reply> {
    const form = new FormData();
    form.append('exposure', exposure);
    form.append('video', new Blob([Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.from(word(tell))])], { type: 'video/webm' }), 'v.webm');
    return ask('/api/video/upload', { method: 'POST', body: form, headers });
  }
  const tellsIn = (reply: Reply, asked = ''): string[] =>
    TELLS.filter((tell) => `${reply.text}${reply.headers}`.toLowerCase().includes(tell.toLowerCase()) && !asked.toLowerCase().includes(tell.toLowerCase()));

  beforeAll(async () => {
    for (const name of ['log', 'warn', 'error', 'info'] as const) {
      jest.spyOn(console, name).mockImplementation((...args: any[]) => {
        const line = args.map((a) => (a instanceof Error ? a.stack : typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
        if (/zq|outside the rules/.test(line)) logged.push(line.slice(0, 2000));
      });
    }
    await db.connect();
    app = (await import('../src/index')).default;
    server = http.createServer(app).listen(0, '127.0.0.1');
    await new Promise((up) => server.once('listening', up));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const user = async (n: string) => {
      const { id } = await one(`INSERT INTO "User" (email, name, "authType") VALUES ($1, $2, 'GITHUB') RETURNING id`, [`${n}-${letters(10)}@example.org`, 'Test']);
      await db.query(`INSERT INTO user_email_proofs (user_id, email, method) SELECT id, email, 'google' FROM "User" WHERE id = $1`, [id]);
      return id as number;
    };
    users = [await user('signer'), await user('someone')];
    const signIn = (id: number) => ({ authorization: `Bearer ${jwt.sign({ userId: id, type: 'access', via: 'google-oauth' }, process.env.ACCESS_SECRET!, { expiresIn: '1h' })}` });
    [signer, someone] = users.map(signIn);

    // The neighbour is in the graph from a public claim, as the pipeline would put it there.
    const inGraph = async (claimId: number, ends: [string, number][]) => {
      const { id } = await one(`INSERT INTO "Node" ("nodeUri", name, "entType", descrip, "claimId") VALUES ($1, 'ENDORSES', 'CLAIM', '', $2) RETURNING id`, [`${process.env.BASE_URL}/claims/${claimId}`, claimId]);
      for (const [label, end] of ends) await db.query(`INSERT INTO "Edge" ("startNodeId", "endNodeId", label, "claimId") VALUES ($1, $2, $3, $4)`, [id, end, label, claimId]);
      return id as number;
    };
    const publicClaim = async (over: object) =>
      (await one(
        `INSERT INTO "Claim" (subject, claim, object, statement, "sourceURI", "issuerId", "effectiveDate", stars, author, proof, "howKnown") VALUES ($1, $8, $2, $3, $4, $5, now(), 5, $6, $7, 'FIRST_HAND') RETURNING id`,
        Object.values({ subject: neighbour, object: null, statement: 'A public thing', sourceURI: null, issuerId: null, author: null, proof: null, claim: 'rated', ...over })
      )).id as number;
    nodes.neighbour = (await one(`INSERT INTO "Node" ("nodeUri", name, "entType", descrip) VALUES ($1, 'Neighbour', 'PERSON', '') RETURNING id`, [neighbour])).id;
    nodes.hidden = (await one(`INSERT INTO "Node" ("nodeUri", name, "entType", descrip, image, thumbnail, exposure) VALUES ($1, $2, 'PERSON', $3, $4, $5, 'PRIVATE') RETURNING id`, Object.values(node))).id;
    await db.query(`INSERT INTO uri_entities (uri, entity_type, entity_table, entity_id, name, image, updated_at) VALUES ($1, 'PERSON', 'Node', '0', $2, $3, now())`, [node.nodeUri, node.name, node.image]);
    open.neighbour = await publicClaim({});
    open.about = await publicClaim({ subject: node.nodeUri, object: neighbour, proof: JSON.stringify({ claim: { subject: node.nodeUri } }) });
    // Written another way, it is still the same node.
    open.object = await publicClaim({ statement: 'One more public thing', object: node.nodeUri.replace('https://example', 'https://Example') + '#top' });
    open.source = await publicClaim({ statement: 'Another public thing', sourceURI: node.nodeUri, issuerId: node.nodeUri, author: node.name });
    nodes.claim = await inGraph(open.neighbour, [['subject', nodes.neighbour]]);
    nodes.about = await inGraph(open.about, [['subject', nodes.hidden], ['object', nodes.neighbour]]);
    await inGraph(open.object, [['subject', nodes.neighbour], ['object', nodes.hidden]]);
    await inGraph(open.source, [['subject', nodes.neighbour], ['source', nodes.hidden]]);

    // A letter somebody put here for its author, who is the private node, and what is said about them.
    const asked = async (view: string) => (await post('/api/testimonial-requests', { view, name: 'Neighbour', link: neighbour }, {})).json;
    letterToken = (await asked('letter')).token;
    const { id: request } = await one('SELECT id FROM testimonial_requests WHERE subject_uri = $1', [neighbour]);
    const answers = (claimId: number, addsTo: number | null) => db.query('INSERT INTO request_answers (claim_id, request_id, adds_to, signer_key_hash) VALUES ($1, $2, $3, $4)', [claimId, request, addsTo, letters(20)]);
    open.letter = await publicClaim({ claim: 'ENDORSES', statement: 'A letter', sourceURI: node.nodeUri, author: node.name, proof: JSON.stringify({ witness: { unsignedBy: node.name } }) });
    await answers(open.letter, null);
    await db.query(`INSERT INTO "Image" ("claimId", url, metadata, "effectiveDate", owner, signature) VALUES ($1, 'https://example.org/letter.pdf', $2, now(), '', '')`, [open.letter, { type: 'letter', contentType: 'application/pdf', filename: 'Letter.pdf', signature: 'before', ink: null, sheet: { heading: 'Re: Neighbour', logo: null } }]);
    open.vouch = await publicClaim({ subject: `${process.env.BASE_URL}/claims/${open.letter}`, claim: 'VALIDATES', statement: 'I was there', author: 'A friend' });
    await answers(open.vouch, open.letter);
    open.fact = (await post('/internal/claims', { subject: node.nodeUri, claim: 'HAS', statement: 'Chair of a group', sourceURI: 'https://example.org/page' }, lan)).json.claim.id;

    const saved = async (name: string, reply: Reply) => {
      if (!reply.json?.claim?.id) throw new Error(`${name} was not saved: ${reply.status} ${reply.text.slice(0, 300)}`);
      ids[name] = reply.json.claim.id;
      return reply;
    };
    const images = [{ filename: `${word('filename')}.png`, contentType: 'image/png', base64: picture('file').toString('base64'), metadata: { caption: word('caption') }, effectiveDate: said.effectiveDate }];
    const { videoUrl } = (await upload('video', 'PRIVATE', signer)).json;
    // Signed in, about something nobody has spoken of.
    await saved('alone', await post('/api/claims', { ...said, images, videoUrl, exposure: 'PRIVATE' }, signer));
    // Signed in, between two things the graph has.
    await saved('between', await post('/api/claims', { ...said, subject: neighbour, object: node.nodeUri, exposure: 'PRIVATE' }, signer));

    // Without an account, on a request link: words, then a drawn name, a link and a video.
    token = (await asked('endorsement')).token;
    await saved('answer', await post(`/api/testimonial-requests/${token}/answers`, { words: said.statement, name: said.author, exposure: 'PRIVATE' }, holder));
    const added = async (body: object) => expect((await post(`/api/claims/${ids.answer}/additions`, body, holder)).status).toBe(200);
    await added({ drawnName: 'M10 10L200 100L300 40L400 150' });
    await added({ link: said.object });
    await added({ videoUrl: (await upload('laterfile', 'PRIVATE', holder)).json.videoUrl });
    ids.addition = (await one('SELECT claim_id FROM request_answers WHERE adds_to = $1', [ids.answer])).claim_id;
    // A letter: its PDF, its logo and the drawn name on it are files too.
    const letterKey = { 'x-lt-request-key': `test-${letters(24)}` };
    await saved('letter', await post(
      `/api/testimonial-requests/${(await asked('letter')).token}/answers`,
      { words: said.statement, name: said.author, ink: 'M10 10L200 100L300 40L400 150', letter: { org: word('org'), logo: `data:image/png;base64,${picture('logo').toString('base64')}` }, exposure: 'PRIVATE' },
      letterKey
    ));
    files.push(...(await db.query('SELECT id FROM "Image" WHERE "claimId" = ANY($1)', [Object.values(ids)])).rows.map((r: any) => r.id));
    // The pipeline is told of them, as it would be if somebody forgot not to.
    for (const id of Object.values(ids)) {
      await fetch(`${process.env.PIPELINE_SERVICE_URL}/process-claim`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ claim_id: id }) }).catch(() => undefined);
    }
    await new Promise((done) => setTimeout(done, 1200)); // which nodes are private is read once a second
  });

  afterAll(async () => {
    if (!users) return;
    const claims = [...Object.values(ids), ...Object.values(open)];
    const urls = (await db.query('SELECT url, metadata FROM "Image" WHERE "claimId" = ANY($1)', [claims])).rows;
    for (const name of JSON.stringify(urls).match(/closed:[0-9a-f]{32}\.\w+/g) ?? []) fs.rmSync(path.join(process.env.LT_PRIVATE_FILES!, name.slice(7)), { force: true });
    const requests = (await db.query('SELECT id FROM testimonial_requests WHERE subject_uri = $1', [neighbour])).rows.map((r: any) => r.id);
    await db.query('DELETE FROM "Edge" WHERE "claimId" = ANY($1)', [claims]);
    await db.query('DELETE FROM "Node" WHERE "claimId" = ANY($1) OR id = ANY($2)', [claims, Object.values(nodes)]);
    // Whatever else was made with these words, so that a failed run leaves nothing either.
    await db.query('DELETE FROM "Node" WHERE "nodeUri" LIKE $1', [`%${W}%`]);
    await db.query('DELETE FROM uri_entities WHERE uri = $1 OR uri LIKE $2', [neighbour, `%${W}%`]);
    await db.query('DELETE FROM "Image" WHERE "claimId" = ANY($1)', [claims]);
    await db.query('DELETE FROM claim_holds WHERE claim_id = ANY($1)', [claims]);
    await db.query('DELETE FROM request_answers WHERE request_id = ANY($1)', [requests]);
    await db.query('DELETE FROM testimonial_requests WHERE id = ANY($1)', [requests]);
    await db.query('DELETE FROM "Claim" WHERE id = ANY($1) OR "issuerId" = ANY($2)', [claims, users.map((id) => `did:web:${new URL(process.env.BASE_URL!).host}:u:${id}`)]);
    for (const table of ['user_dids', 'user_email_proofs']) await db.query(`DELETE FROM ${table} WHERE user_id = ANY($1)`, [users]);
    await db.query('DELETE FROM "User" WHERE id = ANY($1)', [users]);
    await db.end();
    server.close();
  });

  // ── Asking everything ──────────────────────────────────────────────────────

  const routes = (method: string): string[] =>
    app._router.stack.flatMap((layer: any) => (layer.route?.methods[method] ? [layer.route.path].flat() : []));
  const filled = (route: string, values: string[]): string => {
    const left = [...values];
    return route.replace(/:(\w+)(\([^)]*\))?\??/g, () => encodeURIComponent(left.shift() ?? left[0] ?? values[values.length - 1]));
  };
  const places = (route: string) => (route.match(/:\w+/g) ?? []).length;
  /** Every query name any handler reads. */
  const queryNames = (): string[] => {
    const found = new Set<string>();
    const read = (dir: string): void => fs.readdirSync(dir, { withFileTypes: true }).forEach((entry) => {
      const at = path.join(dir, entry.name);
      if (entry.isDirectory()) return read(at);
      const source = fs.readFileSync(at, 'utf8');
      for (const m of source.matchAll(/req\.query(?:\.(\w+)|\[['"](\w+)['"]\])/g)) found.add(m[1] ?? m[2]);
      for (const m of source.matchAll(/\{([^{}]*)\}\s*=\s*req\.query/g)) m[1].split(',').forEach((n) => found.add(/^\s*(\w+)/.exec(n)?.[1] ?? ''));
    });
    read(path.join(__dirname, '../src'));
    found.delete('');
    return [...found];
  };
  const viewers = (): [string, Record<string, string>][] => [['signed out', {}], ['signed in as someone else', someone], ['with a key of their own', { 'x-lt-request-key': `test-${letters(24)}` }]];
  const all = async (work: (() => Promise<void>)[]) => {
    const queue = [...work];
    await Promise.all(Array.from({ length: 8 }, async () => { for (let next = queue.shift(); next; next = queue.shift()) await next(); }));
  };

  it('finds routes to ask', () => {
    expect(routes('get').length).toBeGreaterThan(60);
    expect(queryNames()).toEqual(expect.arrayContaining(['search', 'query', 'subject', 'uri', 'uri1', 'issuer_id', 'token']));
    expect(files.length).toBeGreaterThanOrEqual(5);
  });

  it('by every address: no word, no number, no date, no picture', async () => {
    const hidden = Object.values(ids).map(String);
    const numbers = [...hidden, ...hidden.map((id) => `claim-${id}`), ...files.map(String), ...Object.values(open).map(String), ...Object.values(nodes).map(String)];
    // A file and a claim can have the same number.
    const secretIn = (route: string) => (route.includes('/images/') ? files.map(String) : hidden);
    const uris = [said.subject, said.object, said.sourceURI, node.nodeUri, neighbour, ...hidden.map((id) => `${process.env.BASE_URL}/claims/${id}`)];
    const values = [`node-${nodes.hidden}`, ...numbers, ...uris, ...uris.map((uri) => Buffer.from(uri).toString('base64')), token, W, 'endorsement', 'letter', 'PERSON'];
    const bad: string[] = [];
    const work = routes('get').flatMap((route) => {
      const secret = secretIn(route);
      const sets = places(route) === 0 ? [[]] : places(route) === 1 ? values.map((v) => [v]) : values.flatMap((v) => ['1', ...hidden, 'endorsement'].flatMap((w) => [[v, w], [w, v]]));
      return viewers().flatMap(([who, headers]) => sets.map((set) => async () => {
        const at = filled(route, set);
        const reply = await ask(at, { headers });
        const tells = tellsIn(reply, `${decodeURIComponent(at)}${set.map((v) => Buffer.from(v, 'base64').toString('latin1')).join()}`);
        if (tells.length) bad.push(`${who}: ${at} says ${tells}`);
        if (reply.status === 429) bad.push(`${at} was limited, not answered`);
        // A picture can't be read here. For a private claim there is none, or the one that any number gets.
        if (reply.status === 200 && /^(image|video|application\/pdf)/.test(reply.type) && set.some((v) => secret.includes(v))) {
          const none = await ask(filled(route, set.map((v) => (secret.includes(v) ? '499999999' : v))), { headers });
          if (none.text !== reply.text) bad.push(`${who}: ${at} gives a ${reply.type}`);
        }
      }));
    });
    await all(work);
    expect(bad).toEqual([]);
  });

  it('by asking for what it says: the answer is the one for a word nobody ever wrote', async () => {
    const still = (text: string) => text.replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, 'then').toLowerCase();
    const asked = [said.subject, said.object, said.sourceURI, said.claim, said.statement, said.aspect, said.author, node.nodeUri, node.name, W];
    const alone = [said.subject, said.statement, node.nodeUri, node.name];
    const names = queryNames();
    const bad: string[] = [];
    const compare = (at: (value: string) => string, value: string) => async () => {
      // Claims of one date come in any order, so an answer that differs is asked for again.
      for (let tries = 0; tries < 40; tries++) {
        const [real, control] = await Promise.all([ask(at(value)), ask(at(value.split(W).join(C)))]);
        if (real.status === control.status && still(real.text) === still(control.text).split(C).join(W)) return;
      }
      bad.push(at(value));
    };
    await all(routes('get').flatMap((route) => {
      const to = (v: string) => (places(route) ? filled(route, [v]) : route);
      const each = places(route) ? [] : names;
      return asked.flatMap((value) => [
        ...(places(route) ? [compare(to, value)] : []),
        compare((v) => `${filled(route, [String(open.neighbour)])}?${names.map((n) => `${n}=${encodeURIComponent(v)}`).join('&')}`, value),
        ...(alone.includes(value) ? each.map((n) => compare((v) => `${route}?${n}=${encodeURIComponent(v)}`, value)) : []),
      ]);
    }));
    expect(bad).toEqual([]);
  });

  it('by writing to it as someone else: refused, without a word', async () => {
    const bad: string[] = [];
    const work = ['post', 'put', 'patch', 'delete'].flatMap((method) => routes(method).filter((r) => places(r)).flatMap((route) =>
      Object.values(ids).map((id) => async () => {
        const reply = await ask(filled(route, [String(id)]), { method: method.toUpperCase(), headers: someone, body: { words: 'x', name: 'Someone', claim: 'validated', claimId: id } });
        if (tellsIn(reply).length || reply.status < 400) bad.push(`${method} ${route}: ${reply.status} ${tellsIn(reply)}`);
      })
    ));
    await all(work);
    const replacing = await post('/api/claims', { subject: neighbour, claim: 'rated', statement: 'x', replaceClaimId: ids.alone }, someone);
    expect([replacing.status, tellsIn(replacing)]).toEqual([404, []]);
    expect(bad).toEqual([]);
    expect(await one('SELECT count(*)::int AS n FROM "Claim" WHERE id = ANY($1)', [Object.values(ids)])).toEqual({ n: Object.keys(ids).length });
  });

  // ── What everyone does see ─────────────────────────────────────────────────

  it('says that it is there, and which public nodes it connects', async () => {
    const alone = await ask(`/api/claims/${ids.alone}`);
    expect([alone.status, alone.json]).toEqual([403, { success: false, error: 'Private', claim: { id: ids.alone, exposure: 'PRIVATE' }, connects: [] }]);
    const { json } = await ask(`/api/claims/${ids.between}`);
    expect(json.claim).toEqual({ id: ids.between, exposure: 'PRIVATE' });
    expect(json.connects.map((n: any) => n.nodeUri)).toEqual([neighbour]);
  });

  it('is grey in the graph, from the neighbouring node and from itself', async () => {
    const place = `claim-${ids.between}`;
    const { json: from } = await ask(`/api/node/${nodes.neighbour}`);
    const edge = from.edgesTo.find((e: any) => e.startNodeId === place);
    expect(edge).toMatchObject({ endNodeId: nodes.neighbour, label: '', exposure: 'PRIVATE' });
    expect(edge.startNode).toEqual({ id: place, nodeUri: `${process.env.BASE_URL}/claims/${ids.between}`, name: 'Private', entType: 'CLAIM', descrip: '', image: null, thumbnail: null, claimId: ids.between, editedAt: null, editedBy: null, exposure: 'PRIVATE' });
    for (const at of [`/api/node/${place}`, `/api/claim_graph/${ids.between}`, `/api/graph/${ids.between}`]) {
      const { json } = await ask(at);
      const itself = json.nodes ? json.nodes[0] : json;
      expect(itself.edgesFrom.map((e: any) => e.endNodeId)).toEqual([nodes.neighbour]);
    }
    expect((await ask(`/api/claim_graph/${ids.alone}`)).json.nodes).toHaveLength(1);
  });

  it('shows a private node greyed, and what is said of it without its address', async () => {
    const grey = { id: nodes.hidden, nodeUri: `${process.env.BASE_URL}/explore/node-${nodes.hidden}`, name: 'Private', entType: 'UNKNOWN', descrip: '', image: null, thumbnail: null, exposure: 'PRIVATE' };
    expect((await ask(`/api/node/${nodes.hidden}`)).json).toMatchObject(grey);
    const { json } = await ask(`/api/claims/${open.about}`);
    expect(json.claim).toMatchObject({ subject: grey.nodeUri, object: neighbour, statement: 'A public thing', proof: null });
    expect(json.claim.edges.find((e: any) => e.label === 'subject').endNode).toMatchObject(grey);
    expect((await ask(`/api/reports/claim/${open.about}`)).json.subject.name).toBe('Private');
    expect((await ask(`/api/claims/${open.source}`)).json.claim).toMatchObject({ sourceURI: grey.nodeUri, issuerId: grey.nodeUri, author: null });
  });

  it('leaves a letter by a private author truthful: still not signed here, and by whom is private', async () => {
    const { json } = await ask(`/api/request-views/letter/${open.letter}`);
    expect(json.piece).toMatchObject({ unsigned: true, name: 'Private', link: null, facts: [] });
    expect(json.piece.vouches.map((v: any) => v.name)).toEqual(['A friend']);
  });

  // ── Its signer ─────────────────────────────────────────────────────────────

  it('is read in full by its signer, with its files', async () => {
    const { status, json, text } = await ask(`/api/claims/${ids.alone}`, { headers: signer });
    expect(status).toBe(200);
    for (const [field, value] of Object.entries(said)) if (!['name', 'subjectName', 'effectiveDate'].includes(field)) expect(json.claim[field]).toEqual(value);
    expect(json.claim.effectiveDate).toBe(said.effectiveDate);
    expect(text).toContain(word('caption'));
    expect(json.images).toHaveLength(2);
    for (const { url } of json.images) {
      expect((await ask(url)).text).toMatch(new RegExp(`${W}(file|video)`));
      expect((await ask(url.split('?')[0], { headers: signer })).status).toBe(404);
      // Those addresses open the files of that claim and of no other.
      const other = files[files.length - 1];
      expect((await ask(`/api/images/${other}?${url.split('?')[1]}`)).status).toBe(404);
    }
    expect((await ask('/api/my/claims', { headers: signer })).text).toContain(word('statement'));
  });

  it('is read in full with the signer’s key, and stays private when they put it right', async () => {
    const read = async () => (await ask(`/api/claims/${ids.answer}`, { headers: holder })).json;
    expect((await read()).claim.statement).toBe(said.statement);
    const { document } = (await ask(`/api/claims/${ids.letter}`)).json;
    expect(document).toBeUndefined();
    const corrected = await post(`/api/claims/${ids.answer}/correction`, { words: `${word('corrected')} words`, name: said.author, exposure: 'PUBLIC' }, holder);
    expect(corrected.json.claim).toMatchObject({ id: ids.answer, exposure: 'PRIVATE' });
    expect((await read()).claim.statement).toBe(`${word('corrected')} words`);
    expect((await ask(`/api/claims/${ids.answer}`)).status).toBe(403);
  });

  it('can’t be made of a public claim, or without a signer, or by a route that makes public ones', async () => {
    const mine = await post('/api/claims', { subject: neighbour, claim: 'rated', statement: `Public ${letters(6)}`, exposure: 'PUBLIC' }, signer);
    open.mine = mine.json.claim.id;
    expect(mine.json.claim).not.toHaveProperty('exposure');
    const replaced = await post('/api/claims', { subject: neighbour, claim: 'rated', statement: 'x', replaceClaimId: open.mine, exposure: 'PRIVATE' }, signer);
    expect([replaced.status, replaced.json.code]).toEqual([409, 'ALREADY_PUBLIC']);
    expect((await post('/api/claims', { ...said, exposure: 'HIDDEN' }, signer)).status).toBe(400);
    expect((await post('/api/claims', { ...said, exposure: 'PRIVATE' }, {})).status).toBeGreaterThanOrEqual(400);
    for (const [at, headers] of [
      ['/api/claim', signer],
      ['/api/credentials', signer],
      [`/api/reports/claim/${open.neighbour}/validate`, signer],
      [`/api/claims/${open.letter}/vouch`, holder],
      [`/api/testimonial-requests/${letterToken}/unsigned`, holder],
      ['/internal/claims', lan],
    ] as [string, Record<string, string>][]) {
      const refused = await post(at, { ...said, exposure: 'PRIVATE' }, headers);
      expect([at, refused.status, refused.json.error]).toEqual([at, 400, 'This makes public claims only. Send a private one to /api/claims.']);
    }
  });

  // ── Around the page ────────────────────────────────────────────────────────

  it('has its files where no web server reads', async () => {
    const urls = (await db.query('SELECT url, metadata FROM "Image" WHERE "claimId" = ANY($1)', [Object.values(ids)])).rows;
    const root = process.env.LT_PRIVATE_FILES!;
    for (const web of [process.cwd(), process.env.FRONTEND_DIST!, '/var/www']) expect(path.relative(web, root).startsWith('..')).toBe(true);
    expect(fs.statSync(root).mode & 0o077).toBe(0);
    expect(JSON.stringify(urls)).not.toMatch(/https?:/);
    for (const { url } of urls) {
      expect(url).toMatch(/^closed:/);
      const file = url.slice(7);
      expect(fs.existsSync(path.join(root, file))).toBe(true);
      for (const at of [`${process.env.LT_STORAGE_CDN_URL}/${file}`, `${process.env.BASE_URL}/${file}`, `${process.env.BASE_URL}/api/images/${encodeURIComponent(url)}`]) {
        const reply = await fetch(at).catch(() => null);
        expect(reply?.ok && !/text\/html/.test(reply.headers.get('content-type') ?? '') ? at : null).toBeNull();
      }
    }
  });

  it('is copied nowhere: not to the graph, the names, another network or the log', async () => {
    const { rows } = await db.query(`SELECT table_name t, string_agg(format('%I::text', column_name), ' || '' '' || ') c FROM information_schema.columns WHERE table_schema = 'public' AND table_name IN ('Node', 'Edge', 'uri_entities', 'Credential', 'claim_holds', 'request_answers', 'testimonial_requests') GROUP BY 1`);
    for (const { t, c } of rows) {
      const found = (await db.query(`SELECT * FROM "${t}" WHERE concat(${c.split(` || ' ' || `).join(', ')}) ILIKE $1`, [`%${W}%`])).rows;
      expect(found.map((row: any) => [t, row.nodeUri ?? row.uri]).filter(([, uri]: any) => uri !== node.nodeUri)).toEqual([]);
    }
    expect(await one('SELECT count(*)::int AS n FROM "Edge" WHERE "claimId" = ANY($1)', [Object.values(ids)])).toEqual({ n: 0 });
    const { isAllPublic } = await import('../src/lib/exposure');
    const row = await one('SELECT * FROM "Claim" WHERE id = $1', [ids.alone]);
    expect([await isAllPublic(row), await isAllPublic(await one('SELECT * FROM "Claim" WHERE id = $1', [open.about])), await isAllPublic(await one('SELECT * FROM "Claim" WHERE id = $1', [open.neighbour]))]).toEqual([false, false, true]);
    expect(logged.filter((line) => line.includes('outside the rules'))).toEqual([]);
    // A public claim about the private node is logged with its address.
    // The routes above were asked by its words, and errors repeat what was asked, so: only what was logged of saving it.
    expect(logged.filter((line) => /Prepared claim data|Response:|Request body structure|Processing (image|video)/.test(line) && line.split(node.nodeUri).join('').includes(W))).toEqual([]);
  });

  it('adds nothing to a trust score', async () => {
    const { forgetTrustScore, trustScore } = await import('../src/lib/trustScore');
    const score = async () => { forgetTrustScore(users[1]); return (await trustScore(users[1])).score; };
    const before = await score();
    const praise = { subject: `${process.env.BASE_URL}/user/${users[1]}`, claim: 'ENDORSES', statement: word('praise') };
    ids.praise = (await post('/api/claims', { ...praise, exposure: 'PRIVATE' }, signer)).json.claim.id;
    expect(await score()).toBe(before);
    open.praise = (await post('/api/claims', { ...praise, statement: 'In public' }, signer)).json.claim.id;
    expect(await score()).toBeGreaterThan(before);
  });

  it('goes when its signer deletes it', async () => {
    expect((await ask(`/api/claims/${ids.praise}`, { method: 'DELETE', headers: someone })).status).toBe(404);
    expect((await ask(`/api/claims/${ids.praise}`, { method: 'DELETE', headers: signer })).status).toBe(200);
    expect((await ask(`/api/claims/${ids.praise}`)).status).toBe(404);
  });
});

it('one client reads the database, one module opens what is private, and no SQL goes around them', () => {
  const sources: [string, string][] = [];
  const read = (dir: string): void => fs.readdirSync(dir, { withFileTypes: true }).forEach((entry) => {
    const at = path.join(dir, entry.name);
    if (entry.isDirectory()) read(at);
    else if (at.endsWith('.ts')) sources.push([path.relative(path.join(__dirname, '../src'), at), fs.readFileSync(at, 'utf8')]);
  });
  read(path.join(__dirname, '../src'));
  const having = (what: RegExp) => sources.filter(([, source]) => what.test(source)).map(([at]) => at);
  expect(having(/new PrismaClient\b/)).toEqual(['lib/prisma.ts']);
  expect(having(/\b(FROM|JOIN)\s+"?(Claim|Node|Edge|Image|Credential|uri_entities)\b/)).toEqual(['lib/prisma.ts']);
  expect(having(/import \{[^}]*\b(opened|privateClaimsAbout|privateClaimsBy)\b[^}]*\} from '[^']*\/prisma'/)).toEqual(['lib/exposure.ts']);
});
