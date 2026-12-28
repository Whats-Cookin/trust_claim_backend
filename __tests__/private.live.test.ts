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

import { spawnSync } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import type { AddressInfo } from 'net';
import path from 'path';
import jwt from 'jsonwebtoken';
import { PDFDocument } from 'pdf-lib';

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
const picture = (says: string) =>
  Buffer.concat([Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64'), Buffer.from(says)]);

const node = {
  nodeUri: `https://example.org/${word('nodeuri')}`,
  name: word('nodename'),
  descrip: word('nodedescrip'),
  image: `https://example.org/${word('nodeimage')}.png`,
  thumbnail: `https://example.org/${word('nodethumbnail')}.png`,
};
const neighbour = `https://example.org/neighbour-${letters(8)}`;
/** What went out about the private node before it was private: a claim's record on another network, and a credential with the address in its own. */
const record = `at://did:plc:${word('nodedid')}/com.linkedclaims.claim/${word('noderecord')}`;
const credential = `urn:credential:test:${encodeURIComponent(node.nodeUri)}`;
/** The graph pipeline, beside this repo unless LT_PIPELINE_DIR says where. */
const PIPELINE = process.env.LT_PIPELINE_DIR || path.join(__dirname, '../../trust-claim-data-pipeline');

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
  /** Uploaded a picture, and their own node is private. */
  let uploader: Record<string, string>;
  let users: number[];
  const tells = [...TELLS];
  const key = `test-${letters(24)}`;
  const holder = { 'x-lt-request-key': key };
  let token: string;
  let letterToken: string;
  const lan = { 'x-lt-internal-key': 'a-key-for-this-test-alone', 'x-real-ip': '10.0.0.7' };

  /** Private claims: one by a signed-in person, one by whoever holds a key, a letter, and what they added. */
  const ids: Record<string, number> = {};
  const files: number[] = [];
  /** Files of public claims that name somebody private: two letters and a picture. */
  const shownFiles: number[] = [];
  const wrote: Record<string, { asker: Record<string, string>; signer: Record<string, string>; token: string }> = {};
  /** Public ones: the neighbour's, and those that name the private node, with each end, as the author of a letter, and said by this server. */
  const open: Record<string, number> = {};
  const nodes: Record<string, number> = {};
  /** What the tests add as anybody could: public claims by number, and every address a request was made about. */
  const added: number[] = [];
  const links = new Set<string>([neighbour]);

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
  async function upload(says: string, exposure: string, headers: Record<string, string>): Promise<Reply> {
    const form = new FormData();
    form.append('exposure', exposure);
    form.append('video', new Blob([Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.from(says)])], { type: 'video/webm' }), 'v.webm');
    return ask('/api/video/upload', { method: 'POST', body: form, headers });
  }
  const tellsIn = (reply: Reply, asked = ''): string[] =>
    tells.filter((tell) => `${reply.text}${reply.headers}`.toLowerCase().includes(tell.toLowerCase()) && !asked.toLowerCase().includes(tell.toLowerCase()));

  /** What is in the files of public claims. */
  const inFile = `open-${letters(10)}`;
  const pageOf = (claimId: number) => `${process.env.BASE_URL}/claims/${claimId}`;
  const nodeAt = async (uri: string) => (await one('SELECT id FROM "Node" WHERE "nodeUri" = $1', [uri]))?.id as number;
  const keyed = () => ({ 'x-lt-request-key': `test-${letters(24)}` });
  /** A request, as anyone can make one: about any name and any address. */
  const asked = async (view: string, name = 'Neighbour', link = neighbour) => {
    links.add(link);
    return (await post('/api/testimonial-requests', { view, name, link }, {})).json as { token: string; key: string };
  };
  /** The pipeline does this within a minute, for every public claim. */
  const pipeline = (id: number) => fetch(`${process.env.PIPELINE_SERVICE_URL}/process-claim`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ claim_id: id }) }).catch(() => undefined);
  /** Somebody asks about an address, answers it themselves, and it is in the graph. */
  async function tryAddress(link: string): Promise<number> {
    const { token: theirs } = await asked('endorsement', 'Somebody', link);
    const id = (await post(`/api/testimonial-requests/${theirs}/answers`, { words: `Some words ${letters(6)}`, name: 'Somebody' }, keyed())).json.claim.id;
    added.push(id);
    await pipeline(id);
    return id;
  }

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
    users = [await user('signer'), await user('someone'), await user('uploader')];
    const signIn = (id: number) => ({ authorization: `Bearer ${jwt.sign({ userId: id, type: 'access', via: 'google-oauth' }, process.env.ACCESS_SECRET!, { expiresIn: '1h' })}` });
    [signer, someone, uploader] = users.map(signIn);
    tells.push(`/user/${users[2]}`, `/users/${users[2]}`, `:u:${users[2]}`, `user_${users[2]}/`, `/videos/${users[2]}/`);

    // The neighbour is in the graph from a public claim, as the pipeline would put it there.
    const inGraph = async (claimId: number, ends: [string, number][], uri = pageOf(claimId), descrip = '') => {
      const { id } = await one(`INSERT INTO "Node" ("nodeUri", name, "entType", descrip, "claimId") VALUES ($1, 'ENDORSES', 'CLAIM', $3, $2) RETURNING id`, [uri, claimId, descrip]);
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
    letterToken = (await asked('letter')).token;
    const { id: request } = await one('SELECT id FROM testimonial_requests WHERE subject_uri = $1', [neighbour]);
    const answers = (claimId: number, addsTo: number | null) => db.query('INSERT INTO request_answers (claim_id, request_id, adds_to, signer_key_hash) VALUES ($1, $2, $3, $4)', [claimId, request, addsTo, letters(20)]);
    open.letter = await publicClaim({ claim: 'ENDORSES', statement: 'A letter', sourceURI: node.nodeUri, author: node.name, proof: JSON.stringify({ witness: { unsignedBy: node.name } }) });
    await answers(open.letter, null);
    await db.query(`INSERT INTO "Image" ("claimId", url, metadata, "effectiveDate", owner, signature) VALUES ($1, 'https://example.org/letter.pdf', $2, now(), '', '')`, [open.letter, { type: 'letter', contentType: 'application/pdf', filename: 'Letter.pdf', signature: 'before', ink: null, sheet: { heading: 'Re: Neighbour', logo: null } }]);
    open.vouch = await publicClaim({ subject: `${process.env.BASE_URL}/claims/${open.letter}`, claim: 'VALIDATES', statement: 'I was there', author: 'A friend' });
    await answers(open.vouch, open.letter);
    open.fact = (await post('/internal/claims', { subject: node.nodeUri, claim: 'HAS', statement: 'Chair of a group', sourceURI: 'https://example.org/page' }, lan)).json.claim.id;

    // Letters to the private node, written here and as a PDF, before anyone made it private.
    await db.query(`UPDATE "Node" SET exposure = 'PUBLIC' WHERE id = $1`, [nodes.hidden]);
    const written = await asked('letter', node.name, node.nodeUri);
    wrote.written = { asker: { 'x-lt-request-key': written.key }, signer: keyed(), token: written.token };
    open.written = (await post(`/api/testimonial-requests/${written.token}/answers`, { words: `${node.name} worked here for two years.`, name: 'A Writer', letter: { org: 'An office' } }, wrote.written.signer)).json.claim.id;
    const sheet = await PDFDocument.create();
    sheet.addPage([595, 842]).drawText(`To whom it may concern: ${node.name} worked here.`, { x: 60, y: 760, size: 11 });
    const onPaper = await asked('letter', node.name, node.nodeUri);
    wrote.pdf = { asker: { 'x-lt-request-key': onPaper.key }, signer: keyed(), token: onPaper.token };
    const form = new FormData();
    form.append('document', new Blob([Buffer.from(await sheet.save())], { type: 'application/pdf' }), 'Letter.pdf');
    const { document } = (await ask(`/api/testimonial-requests/${onPaper.token}/document`, { method: 'PUT', body: form, headers: wrote.pdf.asker })).json;
    open.pdf = (await post(`/api/testimonial-requests/${onPaper.token}/answers`, { file: document.digest, name: 'A Writer' }, wrote.pdf.signer)).json.claim.id;
    for (const id of [open.written, open.pdf]) await pipeline(id); // which gives the claim's node its file as a picture
    await db.query(`UPDATE "Node" SET exposure = 'PRIVATE' WHERE id = $1`, [nodes.hidden]);
    // A claim that names it, published before, and what somebody said of that claim.
    open.record = await publicClaim({ subject: node.nodeUri, statement: `${node.name} was here` });
    await db.query('UPDATE "Claim" SET "claimAddress" = $1 WHERE id = $2', [record, open.record]);
    nodes.record = await inGraph(open.record, [['subject', nodes.hidden]], record, `${node.name} was here`);
    open.ofRecord = await publicClaim({ subject: record, claim: 'validated', statement: 'So it was' });
    await inGraph(open.ofRecord, [['subject', nodes.record]]);
    // A credential about it, and somebody who has that.
    await db.query(`INSERT INTO "Credential" (id, canonical_uri, name, credential_schema, issuer, "credentialSubject", "updatedAt") VALUES ($1, $1, $2, 'VerifiableCredential', '"did:web:example.org"', $3, now())`, [credential, node.name, { id: node.nodeUri, name: node.name }]);
    await db.query(`INSERT INTO uri_entities (uri, entity_type, entity_table, entity_id, name, updated_at) VALUES ($1, 'CREDENTIAL', 'Credential', $1, $2, now())`, [credential, node.name]);
    nodes.credential = (await one(`INSERT INTO "Node" ("nodeUri", name, "entType", descrip) VALUES ($1, $2, 'CREDENTIAL', '') RETURNING id`, [credential, node.name])).id;
    open.has = await publicClaim({ claim: 'HAS', object: credential, statement: 'Has it' });
    await inGraph(open.has, [['subject', nodes.neighbour], ['object', nodes.credential]]);
    // A picture somebody put on a claim before their own node was private.
    open.picture = (await post('/api/claims', { subject: neighbour, claim: 'rated', statement: `A picture ${letters(6)}`, images: [{ filename: 'a.png', contentType: 'image/png', base64: picture(inFile).toString('base64'), metadata: {}, effectiveDate: '2026-01-01T00:00:00Z' }] }, uploader)).json.claim.id;
    await pipeline(open.picture);
    nodes.uploader = (await one(`INSERT INTO "Node" ("nodeUri", name, "entType", descrip, exposure) VALUES ($1, 'Uploader', 'PERSON', '', 'PRIVATE') ON CONFLICT ("nodeUri") DO UPDATE SET exposure = 'PRIVATE' RETURNING id`, [`${process.env.BASE_URL}/user/${users[2]}`])).id;
    shownFiles.push(...(await db.query('SELECT id FROM "Image" WHERE "claimId" = ANY($1)', [[open.written, open.pdf, open.picture]])).rows.map((r: any) => r.id));

    const saved = async (name: string, reply: Reply) => {
      if (!reply.json?.claim?.id) throw new Error(`${name} was not saved: ${reply.status} ${reply.text.slice(0, 300)}`);
      ids[name] = reply.json.claim.id;
      return reply;
    };
    const images = [{ filename: `${word('filename')}.png`, contentType: 'image/png', base64: picture(word('file')).toString('base64'), metadata: { caption: word('caption') }, effectiveDate: said.effectiveDate }];
    const { videoUrl } = (await upload(word('video'), 'PRIVATE', signer)).json;
    // Signed in, about something nobody has spoken of.
    await saved('alone', await post('/api/claims', { ...said, images, videoUrl, exposure: 'PRIVATE' }, signer));
    // Signed in, between two things the graph has.
    await saved('between', await post('/api/claims', { ...said, subject: neighbour, object: node.nodeUri, exposure: 'PRIVATE' }, signer));

    // Without an account, on a request link: words, then a drawn name, a link and a video.
    token = (await asked('endorsement')).token;
    await saved('answer', await post(`/api/testimonial-requests/${token}/answers`, { words: said.statement, name: said.author, exposure: 'PRIVATE' }, holder));
    const adds = async (body: object) => expect((await post(`/api/claims/${ids.answer}/additions`, body, holder)).status).toBe(200);
    await adds({ drawnName: 'M10 10L200 100L300 40L400 150' });
    await adds({ link: said.object });
    await adds({ videoUrl: (await upload(word('laterfile'), 'PRIVATE', holder)).json.videoUrl });
    ids.addition = (await one('SELECT claim_id FROM request_answers WHERE adds_to = $1', [ids.answer])).claim_id;
    // A letter: its PDF, its logo and the drawn name on it are files too.
    const letterKey = { 'x-lt-request-key': `test-${letters(24)}` };
    await saved('letter', await post(
      `/api/testimonial-requests/${(await asked('letter')).token}/answers`,
      { words: said.statement, name: said.author, ink: 'M10 10L200 100L300 40L400 150', letter: { org: word('org'), logo: `data:image/png;base64,${picture(word('logo')).toString('base64')}` }, exposure: 'PRIVATE' },
      letterKey
    ));
    files.push(...(await db.query('SELECT id FROM "Image" WHERE "claimId" = ANY($1)', [Object.values(ids)])).rows.map((r: any) => r.id));
    // The pipeline is told of them, as it would be if somebody forgot not to.
    for (const id of Object.values(ids)) await pipeline(id);
    await new Promise((done) => setTimeout(done, 1200)); // which nodes are private is read once a second
  });

  afterAll(async () => {
    if (!users) return;
    await new Promise((done) => setTimeout(done, 3000)); // the pipeline is told of a claim after its reply, and may still be at it
    // Those a failed run has saved, by a route that should have refused them, are found by their words and signer.
    const strays = (await db.query('SELECT id FROM "Claim" WHERE subject LIKE $1 OR "issuerId" = ANY($2)', [`%${W}%`, users.map(String)])).rows.map((r: any) => r.id);
    const claims = [...Object.values(ids), ...Object.values(open), ...added, ...strays];
    const requests = (await db.query('SELECT id, document_url FROM testimonial_requests WHERE subject_uri = ANY($1)', [[...links]])).rows;
    const requestIds = requests.map((r: any) => r.id);
    claims.push(...(await db.query('SELECT claim_id FROM request_answers WHERE request_id = ANY($1)', [requestIds])).rows.map((r: any) => r.claim_id));
    const urls = JSON.stringify([requests, (await db.query('SELECT url, metadata FROM "Image" WHERE "claimId" = ANY($1)', [claims])).rows]);
    for (const name of urls.match(/closed:[0-9a-f]{32}\.\w+/g) ?? []) fs.rmSync(path.join(process.env.LT_PRIVATE_FILES!, name.slice(7)), { force: true });
    await removeStored(urls.match(/https:[^"]+/g) ?? []);
    for (const file of fs.readdirSync('badge-cache')) if (claims.includes(Number(/^(\d+)-/.exec(file)?.[1]))) fs.rmSync(path.join('badge-cache', file));
    const pages = [...links, ...claims.flatMap((id) => [pageOf(id), `${pageOf(id)}?signer`]), ...users.map((id) => `${process.env.BASE_URL}/user/${id}`)];
    await db.query('DELETE FROM "Edge" WHERE "claimId" = ANY($1)', [claims]);
    // Whatever else was made with these words, so that a failed run leaves nothing either.
    await db.query('DELETE FROM "Node" WHERE "claimId" = ANY($1) OR id = ANY($2) OR "nodeUri" = ANY($3) OR "nodeUri" LIKE $4', [claims, Object.values(nodes), pages, `%${W}%`]);
    await db.query('DELETE FROM uri_entities WHERE uri = ANY($1) OR uri LIKE $2', [pages, `%${W}%`]);
    await db.query('DELETE FROM "Credential" WHERE id LIKE $1 OR id = $2', [`%${W}%`, neighbour]);
    await db.query('DELETE FROM "Image" WHERE "claimId" = ANY($1)', [claims]);
    await db.query('DELETE FROM claim_holds WHERE claim_id = ANY($1)', [claims]);
    await db.query('DELETE FROM request_answers WHERE request_id = ANY($1)', [requestIds]);
    await db.query('DELETE FROM testimonial_requests WHERE id = ANY($1)', [requestIds]);
    await db.query('DELETE FROM "Claim" WHERE id = ANY($1) OR "issuerId" = ANY($2)', [claims, users.map((id) => `did:web:${new URL(process.env.BASE_URL!).host}:u:${id}`)]);
    for (const table of ['user_dids', 'user_email_proofs']) await db.query(`DELETE FROM ${table} WHERE user_id = ANY($1)`, [users]);
    await db.query('DELETE FROM "User" WHERE id = ANY($1)', [users]);
    await db.end();
    server.close();
  });
  /** Takes files of these claims out of the bucket, every version, and the pictures made of them here. */
  async function removeStored(urls: string[]): Promise<void> {
    const { getBucketName, getCdnUrl, getS3Client } = await import('../src/api/video/upload');
    const Bucket = getBucketName();
    for (const url of urls.filter((u) => u.startsWith(`${getCdnUrl()}/`))) {
      const { Versions = [] } = await getS3Client().listObjectVersions({ Bucket, Prefix: url.slice(getCdnUrl().length + 1) }).promise();
      for (const { Key, VersionId } of Versions) await getS3Client().deleteObject({ Bucket, Key: Key!, VersionId }).promise();
      fs.rmSync(path.join('badge-cache/letters', crypto.createHash('sha256').update(url).digest('hex').slice(0, 40)), { recursive: true, force: true });
    }
  }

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
    const numbers = [...hidden, ...hidden.map((id) => `claim-${id}`), ...[...files, ...shownFiles, ...Object.values(open), ...Object.values(nodes)].map(String), `private-${nodes.neighbour}`, `private-${nodes.hidden}`];
    // A file and a claim can have the same number.
    const secretIn = (route: string) => (route.includes('/images/') ? files.map(String) : hidden);
    const uris = [said.subject, said.object, said.sourceURI, node.nodeUri, neighbour, ...hidden.map((id) => `${process.env.BASE_URL}/claims/${id}`)];
    const values = [`node-${nodes.hidden}`, ...numbers, ...uris, ...uris.map((uri) => Buffer.from(uri).toString('base64')), token, W, 'endorsement', 'letter', 'PERSON'];
    const bad: string[] = [];
    const work = routes('get').flatMap((route) => {
      const secret = secretIn(route);
      const sets = places(route) === 0 ? [[]] : places(route) === 1 ? values.map((v) => [v]) : values.flatMap((v) => ['1', ...hidden, 'endorsement'].flatMap((w) => [[v, w], [w, v]]));
      // An account's DID document is asked for by the account's number, which a file can have too.
      const others = route === '/u/:id/did.json' ? sets.filter(([id]) => id !== String(users[2])) : sets;
      return viewers().flatMap(([who, headers]) => others.map((set) => async () => {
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
    const asked = [said.subject, said.object, said.sourceURI, said.claim, said.statement, said.aspect, said.author, node.nodeUri, node.name, W, record, credential];
    const alone = [said.subject, said.statement, node.nodeUri, node.name, record, credential];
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

  // ── Ways around it ─────────────────────────────────────────────────────────
  // Each as somebody would try it who has nothing but the numbers and addresses that pages show.

  const greyOf = (json: any) => json.edgesTo.filter((e: any) => e.exposure === 'PRIVATE');
  const greyAddress = (id: number) => `${process.env.BASE_URL}/explore/node-${id}`;

  it('1. who signed a private claim: asking about its signer’s address leads to nothing they added', async () => {
    // The signer's own page is public already, and they say on the private answer that it is theirs.
    const page = `https://example.org/own-${letters(8)}`;
    added.push((await post('/api/claims', { subject: page, claim: 'rated', statement: `Public ${letters(6)}` }, someone)).json.claim.id);
    links.add(page);
    await pipeline(added[added.length - 1]);
    const theirKey = keyed();
    ids.secret = (await post(`/api/testimonial-requests/${(await asked('endorsement')).token}/answers`, { words: word('words'), name: said.author, exposure: 'PRIVATE' }, theirKey)).json.claim.id;
    expect((await post(`/api/claims/${ids.secret}/additions`, { link: page }, theirKey)).status).toBe(200);
    ids.secretLink = (await one('SELECT claim_id FROM request_answers WHERE adds_to = $1', [ids.secret])).claim_id;

    for (const address of [`${pageOf(ids.secret)}?signer`, pageOf(ids.secret)]) {
      await tryAddress(address);
      const from = await ask(`/api/node/${await nodeAt(address)}`);
      expect([from.status, greyOf(from.json)]).toEqual([200, []]);
      expect(from.text).not.toContain(String(ids.secretLink));
      expect((await ask(`/api/node/private-${await nodeAt(address)}`)).status).toBe(404);
    }
    expect((await ask(`/api/claims/${ids.secretLink}`)).json.connects.map((n: any) => n.nodeUri)).toEqual([page]);
  });

  it('2. what a private claim is about: trying an address changes nothing it says', async () => {
    const guess = `https://example.org/guess-${letters(8)}`;
    ids.guessed = (await post('/api/claims', { subject: guess, object: neighbour, claim: said.claim, statement: said.statement, exposure: 'PRIVATE' }, signer)).json.claim.id;
    const before = await ask(`/api/claims/${ids.guessed}`);
    expect(before.json.connects.map((n: any) => n.nodeUri)).toEqual([neighbour]);
    await tryAddress(guess);
    expect((await ask(`/api/claims/${ids.guessed}`)).json).toEqual(before.json);
    // Nor when somebody known here says something of it.
    added.push((await post('/api/claims', { subject: guess, claim: 'rated', statement: `Public ${letters(6)}` }, someone)).json.claim.id);
    await pipeline(added[added.length - 1]);
    expect((await ask(`/api/claims/${ids.guessed}`)).json).toEqual(before.json);
    // The page of that address says that something private is there, and not which.
    const at = await nodeAt(guess);
    for (const from of [await ask(`/api/node/${at}`), await ask(`/api/node/${at}/expand`)]) {
      expect(greyOf(from.json)).toMatchObject([{ startNodeId: `private-${at}`, claimId: null, startNode: { name: 'Private', claimId: null, nodeUri: greyAddress(at) } }]);
      expect(from.text).not.toContain(String(ids.guessed));
    }
    const mark = await ask(`/api/node/private-${at}`);
    expect(mark.json).toMatchObject({ id: `private-${at}`, exposure: 'PRIVATE', edgesFrom: [{ endNodeId: at }], edgesTo: [] });
    expect(mark.text).not.toContain(String(ids.guessed));
    expect((await ask(`/api/node/private-${nodes.neighbour}`)).status).toBe(404);
  });

  it('3. a private node’s name: not in a letter to it, nor in the file of one', async () => {
    for (const [kind, { asker, signer: writer, token: request }] of Object.entries(wrote)) {
      const id = open[kind];
      const { json, text } = await ask(`/api/request-views/letter/${id}`);
      expect(json.piece).toMatchObject({ on: { name: 'Private', link: greyAddress(nodes.hidden) }, name: 'A Writer', letter: null });
      expect(json.piece.words).toMatch(kind === 'pdf' ? /^Recommendation letter for Private\. PDF z/ : /^Private worked here for two years\.$/);
      expect(tellsIn({ text } as Reply)).toEqual([]);
      const { document } = (await ask(`/api/claims/${id}`)).json;
      expect(document).toBeUndefined();
      const inGraph = await ask(`/api/claim_graph/${id}`);
      expect(inGraph.json.nodes.find((n: any) => n.claimId === id)).toMatchObject({ nodeUri: pageOf(id), image: null });
      expect(tellsIn(inGraph)).toEqual([]);
      const rows = (await db.query('SELECT id FROM "Image" WHERE "claimId" = $1', [id])).rows;
      for (const at of [`/api/claims/${id}/letter.pdf`, `/api/claims/${id}/letter/1.jpg`, ...rows.flatMap((r: any) => [`/api/images/${r.id}`, `/api/images/${r.id}/metadata`])]) {
        expect([at, (await ask(at)).status]).toEqual([at, 404]);
      }
      // Who wrote it and who asked for it still have it.
      const own = (await ask(`/api/claims/${id}`, { headers: writer })).json.document.url.replace(process.env.BASE_URL, '');
      const { answers } = (await ask(`/api/testimonial-requests/${request}/answers`, { headers: asker })).json;
      expect(answers).toMatchObject([{ id, on: { name: node.name, link: node.nodeUri } }]);
      if (kind === 'written') expect(answers[0].letter.sheet.heading).toBe(`Re: ${node.name}`);
      for (const at of [own, answers[0].letter.pdf]) expect((await ask(at)).text.slice(0, 5)).toBe('%PDF-');
    }
  });

  it('4. a private node’s address: looked for like one that nobody wrote, for as long', async () => {
    const never = node.nodeUri.split(W).join(C);
    const middle = (times: number[]) => times.sort((a, b) => a - b)[Math.floor(times.length / 2)];
    for (const at of ['/api/identity/subjects?uri=', '/api/claims/subject/', '/api/claim?subject=', '/api/reports/entity/', '/api/feed?search=']) {
      const took: Record<string, number[]> = { [node.nodeUri]: [], [never]: [] };
      for (let i = 0; i < 25; i++) {
        for (const uri of i % 2 ? [node.nodeUri, never] : [never, node.nodeUri]) {
          const start = process.hrtime.bigint();
          await ask(`${at}${encodeURIComponent(uri)}`);
          took[uri].push(Number(process.hrtime.bigint() - start) / 1e6);
        }
      }
      const ratio = middle(took[node.nodeUri]) / middle(took[never]);
      expect([at, ratio > 0.7 && ratio < 1.4 ? 'alike' : `${ratio.toFixed(2)} times as long`]).toEqual([at, 'alike']);
    }
    // Said twice, it is refused the same way.
    const twice = async (subject: string) => {
      const body = { subject, claim: 'rated', statement: `Twice ${letters(6)}` };
      const first = (await post('/api/claims', body, someone)).json.claim.id;
      added.push(first);
      links.add(subject);
      const { status, json } = await post('/api/claims', body, someone);
      return [status, Object.keys(json), json.existingClaim?.id === first, json.existingClaim?.subject === subject];
    };
    expect(await twice(node.nodeUri)).toEqual(await twice(never));
  });

  it('5. a credential about a private node: by its subject, its name, its own address and in the graph', async () => {
    for (const at of ['', `?subject=${encodeURIComponent(node.nodeUri)}`, `?name=${node.name}`, '?issuer=did:web:example.org', '?limit=100&sort=name']) {
      const { status, json, text } = await ask(`/api/credentials${at}`);
      expect([at, status, tellsIn({ text } as Reply), json.credentials.some((c: any) => c.id === credential)]).toEqual([at, 200, [], false]);
    }
    expect((await ask(`/api/credentials?subject=${encodeURIComponent(node.nodeUri)}`)).json).toMatchObject({ credentials: [], total: 0 });
    expect((await ask(`/api/credentials/${encodeURIComponent(credential)}`)).status).toBe(404);
    expect((await ask(`/api/node/${nodes.credential}`)).json).toMatchObject({ name: 'Private', nodeUri: greyAddress(nodes.credential), exposure: 'PRIVATE' });
    expect((await ask(`/api/claims/${open.has}`)).json.claim).toMatchObject({ subject: neighbour, object: greyAddress(nodes.credential) });
    // One that takes the address of a page that is there already hides itself, and not the page.
    await db.query(`INSERT INTO "Credential" (id, canonical_uri, name, "credentialSubject", "updatedAt") VALUES ($1, $1, 'x', $2, now())`, [neighbour, { id: node.nodeUri }]);
    await new Promise((done) => setTimeout(done, 1200));
    expect((await ask(`/api/credentials/${encodeURIComponent(neighbour)}`)).status).toBe(404);
    expect((await ask(`/api/node/${nodes.neighbour}`)).json).toMatchObject({ name: 'Neighbour', nodeUri: neighbour });
    await db.query('DELETE FROM "Credential" WHERE id = $1', [neighbour]);
  });

  it('6. who uploaded a file: not from its owner, its address in storage, or who signed the claim', async () => {
    const { videoUrl } = (await upload(inFile, 'PUBLIC', uploader)).json;
    open.video = (await post('/api/claims', { subject: neighbour, claim: 'rated', statement: `A video ${letters(6)}`, videoUrl }, uploader)).json.claim.id;
    const grey = greyAddress(nodes.uploader);
    for (const claimId of [open.picture, open.video]) {
      const { id } = await one('SELECT id FROM "Image" WHERE "claimId" = $1', [claimId]);
      const metadata = await ask(`/api/images/${id}/metadata`);
      expect(metadata.json).toMatchObject({ owner: grey, url: `${process.env.BASE_URL}/api/images/${id}` });
      const claim = await ask(`/api/claims/${claimId}`);
      expect(claim.json.claim).toMatchObject({ sourceURI: grey, issuerId: grey, proof: null });
      for (const at of [`/api/images/${id}/metadata`, `/api/claims/${claimId}`, `/api/reports/claim/${claimId}`, `/api/node/${await nodeAt(pageOf(claimId))}`]) expect([at, tellsIn(await ask(at))]).toEqual([at, []]);
      // The file itself is public, and comes from here.
      const file = await ask(`/api/images/${id}`);
      expect([file.status, file.text.includes(inFile), tellsIn(file)]).toEqual([200, true, []]);
      const part = await ask(`/api/images/${id}`, { headers: { range: 'bytes=0-3' } });
      expect([part.status, part.text.length]).toEqual([206, 4]);
    }
    // Nor from the answer they give somebody, for whoever asked.
    const { token: request, key: ownerKey } = await asked('endorsement');
    added.push((await post(`/api/testimonial-requests/${request}/answers`, { words: 'Signed in', name: 'Uploader' }, { ...uploader, ...keyed() })).json.claim.id);
    const theirs = await ask(`/api/testimonial-requests/${request}/answers`, { headers: { 'x-lt-request-key': ownerKey } });
    expect([theirs.json.answers[0].name, tellsIn(theirs)]).toEqual(['Private', []]);
    // It is theirs as before.
    expect((await ask('/api/my/claims', { headers: uploader })).json.claims.map((c: any) => c.id)).toEqual(expect.arrayContaining([open.picture, open.video]));
    expect((await ask(`/api/claims/${open.video}`, { method: 'DELETE', headers: someone })).status).toBe(403);
    expect((await ask(`/api/claims/${open.video}`, { method: 'DELETE', headers: uploader })).status).toBe(200);
  });

  it('7. the record of a claim on another network: not on the claim, its node, or what is said of it', async () => {
    const { json, text } = await ask(`/api/claims/${open.record}`);
    expect(json.claim).toMatchObject({ subject: greyAddress(nodes.hidden), claimAddress: null, statement: 'Private was here' });
    expect(json.claim.edges[0].startNode).toMatchObject({ nodeUri: pageOf(open.record), descrip: 'Private was here' });
    expect(tellsIn({ text } as Reply)).toEqual([]);
    expect((await ask(`/api/claims/${open.ofRecord}`)).json.claim.subject).toBe(pageOf(open.record));
    expect((await ask(`/api/atproto/check?claimAddress=${encodeURIComponent(record)}`)).json).toEqual({ exists: false, claim: null });
    expect((await ask('/api/atproto/claims?subject=*&limit=200')).json.claims.map((c: any) => c.id)).not.toContain(open.record);
    // What was said of it is still with it.
    expect((await ask(`/api/reports/claim/${open.record}`)).json.validations.map((v: any) => v.id)).toEqual([open.ofRecord]);
  });

  it('8. whether a private answer has come: the asker can change their request as before it', async () => {
    const { token: request, key: ownerKey } = await asked('endorsement');
    const change = (name: string) => ask(`/api/testimonial-requests/${request}`, { method: 'PUT', body: { name, link: neighbour }, headers: { 'x-lt-request-key': ownerKey } });
    const page = async () => [await change('Neighbour'), await ask(`/api/testimonial-requests/${request}`), await ask(`/api/testimonial-requests/${request}/answers`, { headers: { 'x-lt-request-key': ownerKey } })].map(({ status, text }) => [status, text]);
    const before = await page();
    expect(before[0][0]).toBe(200);
    const theirKey = keyed();
    ids.unseen = (await post(`/api/testimonial-requests/${request}/answers`, { words: word('unseen'), name: said.author, exposure: 'PRIVATE' }, theirKey)).json.claim.id;
    expect((await post(`/api/claims/${ids.unseen}/additions`, { link: said.object }, theirKey)).status).toBe(200);
    expect(await page()).toEqual(before);
    expect((await change('Another name')).status).toBe(200);
    expect((await ask(`/api/claims/${ids.unseen}`, { headers: theirKey })).json.claim).toMatchObject({ subject: neighbour, statement: word('unseen') });
    // A public one holds it, as before.
    added.push((await post(`/api/testimonial-requests/${request}/answers`, { words: 'In public', name: 'Somebody' }, keyed())).json.claim.id);
    expect((await change('Neighbour')).status).toBe(409);
  });

  it('9. the log of the graph pipeline: no address, and nobody else reads it', () => {
    const python = ['venv', 'penv'].map((dir) => path.join(PIPELINE, dir, 'bin/python')).find((file) => fs.existsSync(file))!;
    const run = spawnSync(python, ['-c', `from claims_to_nodes.pipe import process_targeted\nfor claim in ${JSON.stringify([open.about, open.source, open.record])}: process_targeted(claim)`], { cwd: PIPELINE, encoding: 'utf8' });
    expect(run.status).toBe(0);
    expect(tellsIn({ text: `${run.stdout}${run.stderr}` } as Reply)).toEqual([]);
    const timer = spawnSync('crontab', ['-l'], { encoding: 'utf8' }).stdout.split('\n').filter((line) => /^[^#].*run_pipe\.py/.test(line));
    for (const line of timer) {
      const log = />>?\s*(\S+)/.exec(line)?.[1];
      if (log && fs.existsSync(log)) expect([log, fs.statSync(log).mode & 0o077]).toEqual([log, 0]);
    }
  });

  // ── Asked for private ──────────────────────────────────────────────────────

  const REFUSED = 'This makes public claims only. Send a private one to /api/claims.';
  const additionTo = async (id: number) => (await one('SELECT claim_id FROM request_answers WHERE adds_to = $1 ORDER BY claim_id DESC', [id]))?.claim_id as number;
  /** Somebody's answer in public, in the graph. */
  async function answerAs(name: string, theirKey: Record<string, string>, body: object = {}): Promise<number> {
    const { token: request } = await asked('endorsement');
    const id = (await post(`/api/testimonial-requests/${request}/answers`, { words: `Some words ${letters(6)}`, name, ...body }, theirKey)).json.claim.id;
    added.push(id);
    await pipeline(id);
    return id;
  }

  it('10. asked for private, no route that saves passes over the word', async () => {
    // These keep a claim private, or say why not. Those with a file in their form read it themselves: each is tried below.
    const keep = ['/api/claims', '/api/v4/claims', '/api/testimonial-requests/:token/answers', '/api/claims/:id/correction', '/api/claims/:id/additions'];
    const forms = ['/api/claim/v2', '/api/video/upload', '/api/testimonial-requests/:token/document'];
    const bad: string[] = [];
    await all(['post', 'put', 'patch'].flatMap((method) => routes(method).flatMap((route) => {
      const refused = async (at: string, body: object) => {
        const { status, json } = await ask(at, { method: method.toUpperCase(), body, headers: { ...signer, ...lan } });
        if (status !== 400 || json?.error !== REFUSED) bad.push(`${method} ${at}: ${status}`);
      };
      const at = filled(route, ['1']);
      return [() => refused(`${at}?exposure=PRIVATE`, said), ...(keep.includes(route) ? [] : [() => refused(at, { ...said, exposure: 'PRIVATE' })])];
    })));
    expect(bad).toEqual([]);
    expect(forms.every((route) => [...routes('post'), ...routes('put')].includes(route))).toBe(true);

    // What is added to a public answer is public. Asked otherwise, nothing of it is there: no claim, no file.
    const { getBucketName, getS3Client } = await import('../src/api/video/upload');
    const theirKey = keyed();
    const id = await answerAs('Somebody', theirKey);
    const { videoUrl } = (await upload(word('kept'), 'PRIVATE', theirKey)).json;
    for (const body of [{ drawnName: 'M10 10L200 100L300 40L400 150' }, { link: `https://example.org/link-${letters(8)}` }, { videoUrl }, { signIn: true }, { email: 'x@example.org', code: '1' }]) {
      expect([body, (await post(`/api/claims/${id}/additions`, { ...body, exposure: 'PRIVATE' }, { ...signer, ...theirKey })).status]).toEqual([body, 409]);
      expect((await post(`/api/claims/${id}/additions`, { ...body, exposure: 'HIDDEN' }, theirKey)).status).toBe(400);
    }
    fs.rmSync(path.join(process.env.LT_PRIVATE_FILES!, videoUrl.slice(7)));
    expect(await one('SELECT (SELECT count(*) FROM request_answers WHERE adds_to = $1)::int AS claims, (SELECT count(*) FROM "Image" WHERE "claimId" = $1)::int AS files', [id])).toEqual({ claims: 0, files: 0 });
    expect((await getS3Client().listObjectsV2({ Bucket: getBucketName(), Prefix: `images/drawn-names/${id}_` }).promise()).KeyCount).toBe(0);
    // Nor is an answer that went out made private by sending it again.
    const { token: request } = await asked('endorsement');
    const twice = keyed();
    added.push((await post(`/api/testimonial-requests/${request}/answers`, { words: 'In public', name: 'Somebody' }, twice)).json.claim.id);
    expect((await post(`/api/testimonial-requests/${request}/answers`, { words: 'In public', name: 'Somebody', exposure: 'PRIVATE' }, twice)).status).toBe(409);

    // The old form has the claim as text in it.
    const uploads = () => (fs.existsSync('uploads') ? fs.readdirSync('uploads').length : 0);
    const before = uploads();
    const form = new FormData();
    form.append('dto', JSON.stringify({ ...said, exposure: 'PRIVATE' }));
    form.append('images', new Blob([picture(word('form'))], { type: 'image/png' }), 'a.png');
    expect(await ask('/api/claim/v2', { method: 'POST', body: form, headers: signer })).toMatchObject({ status: 400, json: { error: REFUSED } });
    expect(uploads()).toBe(before);
    expect(await one('SELECT count(*)::int AS n FROM "Claim" WHERE subject = $1 AND "issuerId" = $2', [said.subject, String(users[0])])).toEqual({ n: 0 });
    // So has the file somebody puts with a request for a letter.
    const letter = await asked('letter');
    const file = new FormData();
    file.append('exposure', 'PRIVATE');
    file.append('document', new Blob([Buffer.from(await (await PDFDocument.create()).save())], { type: 'application/pdf' }), 'Letter.pdf');
    expect(await ask(`/api/testimonial-requests/${letter.token}/document`, { method: 'PUT', body: file, headers: { 'x-lt-request-key': letter.key } })).toMatchObject({ status: 400, json: { error: REFUSED } });
    expect((await ask(`/api/testimonial-requests/${letter.token}/document.pdf`)).status).toBe(404);
  });

  it('11. a link to the signer’s own page, when that is a private node: nothing says that it is theirs', async () => {
    const name = 'Ann Example';
    for (const when of ['before', 'after']) {
      const page = `https://example.org/page-${letters(8)}`;
      links.add(page);
      const [{ id: node }] = (await db.query(`INSERT INTO "Node" ("nodeUri", name, "entType", descrip) VALUES ($1, 'A page', 'PERSON', '') RETURNING id`, [page])).rows;
      const hide = async () => {
        await db.query(`UPDATE "Node" SET exposure = 'PRIVATE' WHERE id = $1`, [node]);
        await new Promise((done) => setTimeout(done, 1200));
      };
      if (when === 'before') await hide();
      const theirKey = keyed();
      const answer = await answerAs(name, theirKey);
      expect((await post(`/api/claims/${answer}/additions`, { link: page }, theirKey)).status).toBe(200);
      const addition = await additionTo(answer);
      added.push(addition);
      await pipeline(addition);
      await db.query('DELETE FROM claim_holds WHERE claim_id = ANY($1)', [[answer, addition]]); // an asker with trust: nothing else hides them
      if (when === 'after') await hide();

      const itself = { id: addition, exposure: 'PRIVATE' };
      expect(await ask(`/api/claims/${addition}`)).toMatchObject({ status: 403, json: { success: false, error: 'Private', claim: itself, connects: [] } });
      const inGraph = await ask(`/api/claim_graph/${addition}`);
      expect(inGraph.json).toMatchObject({ count: 1, nodes: [{ id: `claim-${addition}`, name: 'Private', edgesFrom: [], edgesTo: [] }] });
      const claimNode = await nodeAt(pageOf(addition));
      const signerNode = await nodeAt(`${pageOf(answer)}?signer`);
      const about = [`/api/claims/${addition}`, `/api/claim/${addition}`, `/api/claim_graph/${addition}`, `/api/graph/${addition}`, `/api/reports/claim/${addition}`, `/api/page-title/${addition}`, `/api/share/${addition}`, `/claims/${addition}`, `/api/node/${claimNode}`, `/api/node/${claimNode}/expand`, `/api/node/${node}`, `/api/node/${node}/expand`];
      for (const at of about) {
        const { text } = await ask(at);
        expect([when, at, [name, 'SAME_AS', '?signer', page, `node-${signerNode}`].filter((tell) => text.includes(tell))]).toEqual([when, at, []]);
      }
      // Nor from the other side: the signer's answer, and whatever is asked by their address.
      const uri = encodeURIComponent(`${pageOf(answer)}?signer`);
      for (const at of [`/api/claims/${answer}`, `/api/claim_graph/${answer}`, `/api/request-views/endorsement/${answer}`, `/api/reports/claim/${answer}`, `/api/node/${signerNode}`, `/api/node/${signerNode}/expand`, `/api/claims/subject/${uri}`, `/api/claim?subject=${uri}`, `/api/identity/subjects?uri=${uri}`, `/api/graph/${uri}`, `/api/reports/entity/${uri}`]) {
        const { text } = await ask(at);
        expect([when, at, ['SAME_AS', page, greyAddress(node), `${addition}`].filter((tell) => text.includes(tell))]).toEqual([when, at, []]);
      }
      expect((await ask(`/api/claim?subject=${uri}`)).json).toMatchObject({ claims: [], pagination: { total: 0 } });

      // Its signer reads it in full, and it takes one link, as any answer.
      expect((await ask(`/api/claims/${addition}`, { headers: theirKey })).json.claim).toMatchObject({ claim: 'SAME_AS', object: page, author: name });
      expect((await post(`/api/claims/${answer}/additions`, { link: page }, theirKey)).json).toEqual({ success: true });
      expect((await post(`/api/claims/${answer}/additions`, { link: 'https://example.org/another' }, theirKey)).status).toBe(409);
      expect(await additionTo(answer)).toBe(addition);
    }
  });

  it('12. an answer held out of the graph is held in private too, until somebody stands behind it', async () => {
    const page = `https://example.org/held-${letters(8)}`;
    links.add(page);
    added.push((await post('/api/claims', { subject: page, claim: 'rated', statement: `Public ${letters(6)}` }, someone)).json.claim.id);
    await pipeline(added[added.length - 1]);
    const at = await nodeAt(page);
    const seen = async () => (await Promise.all([`/api/node/${at}`, `/api/node/${at}/expand`, `/api/claim_graph/${added[added.length - 1]}`, `/api/graph/${encodeURIComponent(page)}`, `/api/node/private-${at}`].map((from) => ask(from)))).map(({ status, text }) => [status, text]);
    const before = await seen();
    const { token: request } = await asked('endorsement', 'Somebody', page);
    ids.held = (await post(`/api/testimonial-requests/${request}/answers`, { words: word('held'), name: said.author, exposure: 'PRIVATE' }, keyed())).json.claim.id;
    expect(await one('SELECT reason FROM claim_holds WHERE claim_id = $1', [ids.held])).toEqual({ reason: 'asker-without-trust' });
    expect(await seen()).toEqual(before);
    // It is there for who looks at it itself, like a held one in public.
    expect((await ask(`/api/claims/${ids.held}`)).json.connects.map((n: any) => n.id)).toEqual([at]);
    expect((await ask(`/api/claim_graph/${ids.held}`)).json.nodes.map((n: any) => n.id)).toEqual([`claim-${ids.held}`, at]);
    await db.query('DELETE FROM claim_holds WHERE claim_id = $1', [ids.held]);
    expect(greyOf((await ask(`/api/node/${at}`)).json).map((e: any) => e.claimId)).toEqual([ids.held]);
  });

  it('13. the same words in private and then in public: its signer may, and nobody else learns of it', async () => {
    const words = { subject: neighbour, claim: 'rated', statement: `Said twice ${letters(8)}` };
    ids.again = (await post('/api/claims', { ...words, exposure: 'PRIVATE' }, signer)).json.claim.id;
    // Somebody else says them like words that nobody said before.
    const as = async (body: object, headers: Record<string, string>) => {
      const reply = await post('/api/claims', body, headers);
      if (reply.json.claim?.id) added.push(reply.json.claim.id);
      return [reply.status, Object.keys(reply.json), reply.json.code];
    };
    expect(await as(words, someone)).toEqual(await as({ ...words, statement: `Never said ${letters(8)}` }, someone));
    // Nor can they try what a private answer says, by its signer's address.
    const guess = async (statement: string) => as({ subject: neighbour, claim: 'ENDORSES', statement, sourceURI: `${pageOf(ids.answer)}?signer`, inviteToken: token }, {});
    const { statement } = await one('SELECT statement FROM "Claim" WHERE id = $1', [ids.answer]);
    expect(await guess(statement)).toEqual(await guess(`${statement} not`));
    expect((await guess(statement))[0]).toBe(403);

    // Its signer is told which one it is, and with replace the public one takes its place.
    const there = await post('/api/claims', words, signer);
    expect([there.status, there.json.existingClaim]).toMatchObject([409, { id: ids.again, exposure: 'PRIVATE' }]);
    expect((await ask(`/api/claims/${ids.again}`)).status).toBe(403);
    const kept = await post('/api/claims', { ...words, exposure: 'PRIVATE', replace: true }, signer);
    expect([kept.status, kept.json.claim.exposure]).toEqual([200, 'PRIVATE']);
    const { status, json } = await post('/api/claims', { ...words, replace: true }, signer);
    expect([status, json.replacedClaimId, json.claim.exposure]).toEqual([200, kept.json.claim.id, undefined]);
    open.again = json.claim.id;
    expect((await ask(`/api/claims/${open.again}`)).json.claim.statement).toBe(words.statement);
    for (const gone of [ids.again, kept.json.claim.id]) expect((await ask(`/api/claims/${gone}`)).status).toBe(404);
    delete ids.again;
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
    const others = (await db.query('SELECT id FROM "Image" WHERE "claimId" = ANY($1) AND "claimId" <> $2', [Object.values(ids), ids.alone])).rows.map((r: any) => r.id);
    expect(others.length).toBeGreaterThan(0);
    for (const { url } of json.images) {
      expect((await ask(url)).text).toMatch(new RegExp(`${W}(file|video)`));
      expect((await ask(url.split('?')[0], { headers: signer })).status).toBe(404);
      // Those addresses open the files of that claim and of no other.
      for (const other of others) expect((await ask(`/api/images/${other}?${url.split('?')[1]}`)).status).toBe(404);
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
      // The private node's own words, which all begin alike, are in these tables. A private claim's are not.
      expect(found.map((row: any) => JSON.stringify(row).split(`${W}node`).join('')).filter((row: string) => row.includes(W))).toEqual([]);
    }
    expect(await one('SELECT count(*)::int AS n FROM "Edge" WHERE "claimId" = ANY($1)', [Object.values(ids)])).toEqual({ n: 0 });
    const { isAllPublic } = await import('../src/lib/exposure');
    const row = await one('SELECT * FROM "Claim" WHERE id = $1', [ids.alone]);
    expect([await isAllPublic(row), await isAllPublic(await one('SELECT * FROM "Claim" WHERE id = $1', [open.about])), await isAllPublic(await one('SELECT * FROM "Claim" WHERE id = $1', [open.neighbour]))]).toEqual([false, false, true]);
    expect(logged.filter((line) => line.includes('outside the rules'))).toEqual([]);
    // A public claim about the private node is logged with its address.
    // The routes above were asked by its words, and errors repeat what was asked, so: only what was logged of saving it.
    expect(logged.filter((line) => /Prepared claim data|Response:|Request body structure|Processing (image|video)/.test(line) && line.split(`${W}node`).join('').includes(W))).toEqual([]);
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
  // lib/shown.ts is the rules: it looks for the credentials they are about.
  expect(having(/\b(FROM|JOIN)\s+"?(Claim|Node|Edge|Image|Credential|uri_entities)\b/)).toEqual(['lib/prisma.ts', 'lib/shown.ts']);
  expect(having(/import \{[^}]*\b(opened|privateClaimsAbout|privateClaimsBy|privateClaimWith|withheldLevel)\b[^}]*\} from '[^']*\/prisma'/)).toEqual(['lib/exposure.ts']);
});
