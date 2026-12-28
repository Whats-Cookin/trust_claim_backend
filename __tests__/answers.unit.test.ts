// What an answer to a request link leaves behind: its claim, and its signer in the graph.
const db: any = {
  claim: { findFirst: jest.fn(async () => null), create: jest.fn(async ({ data }: any) => ({ ...data })) },
  node: { findUnique: jest.fn(), upsert: jest.fn() },
  requestAnswer: { create: jest.fn(), findFirst: jest.fn(async () => null), findMany: jest.fn(async () => []) },
  testimonialRequest: { findUnique: jest.fn() },
  oidcClient: { findUnique: jest.fn(async () => null) },
  $queryRaw: jest.fn(async () => [{ id: BigInt(77) }]),
  $executeRaw: jest.fn(),
};
db.$transaction = jest.fn((work: any) => work(db));
jest.mock('../src/lib/prisma', () => {
  const prisma = new Proxy({}, { get: (_, name) => db[name] });
  return { prisma, inside: prisma, opened: () => prisma };
});
jest.mock('../src/lib/claimSigning', () => ({ signWitnessedClaim: jest.fn(async () => '{}') }));
jest.mock('../src/services/pipelineTrigger', () => ({ PipelineTrigger: { processClaim: jest.fn(async () => undefined) } }));
jest.mock('../src/services/atprotoPublisher', () => ({ AtprotoPublisher: { publishClaim: jest.fn(async () => undefined) } }));
const authorize = jest.fn();
jest.mock('../src/services/atprotoOAuth', () => ({ AtprotoOAuth: { authorize } }));

import { atprotoAuthorize } from '../src/api/authApi';
import { createClaim, deleteClaim } from '../src/api/claims';
import { changeRequest, prepareAnswer, prepareCorrection } from '../src/api/requestViews';
import { appPageHeaders } from '../src/api/testimonialRequests';
import { signWitnessedClaim } from '../src/lib/claimSigning';
import { keyHash, signerUri } from '../src/lib/requests';

const reply = () => {
  const res: any = { json: jest.fn() };
  res.status = jest.fn(() => res);
  return res;
};
const body = { subject: 'https://example.org/ada', claim: 'ENDORSES', statement: 'She shipped it', howKnown: 'FIRST_HAND', author: 'Grace Hopper' };
const answer = (sent: object = {}) =>
  createClaim({ headers: {}, body: { ...body, ...sent }, answering: { requestId: 1, signerKeyHash: 'k', hold: 'asker-without-trust' } } as any, reply());

beforeAll(() => ['log', 'warn', 'error'].forEach((name) => jest.spyOn(console, name as 'log').mockImplementation(() => undefined)));
beforeEach(() => {
  db.claim.findFirst.mockResolvedValue(null);
  db.claim.create.mockImplementation(async ({ data }: any) => ({ ...data }));
  db.$queryRaw.mockResolvedValue([{ id: BigInt(77) }]);
  db.$transaction.mockImplementation((work: any) => work(db));
  (signWitnessedClaim as jest.Mock).mockResolvedValue('{}');
});

describe('an answer', () => {
  it('says how sure its signer is only when they said so', async () => {
    await answer();
    await answer({ confidence: 0.8 });
    expect(db.claim.create.mock.calls.map(([{ data }]: any) => data.confidence)).toEqual([null, 0.8]);
    expect((signWitnessedClaim as jest.Mock).mock.calls.map(([claim]) => claim.confidence)).toEqual([null, 0.8]);
  });

  it.each([
    ['nobody yet', null, true],
    ['a piece of its address', { name: '77' }, true],
    ['a name', { name: 'Rear Admiral Hopper' }, false],
  ])('names its signer in the graph when the node has %s', async (_, node, named) => {
    db.node.findUnique.mockResolvedValue(node);
    await answer();
    if (!named) return expect(db.node.upsert).not.toHaveBeenCalled();
    const signer = { name: 'Grace Hopper', entType: 'PERSON' };
    expect(db.node.upsert).toHaveBeenCalledWith({ where: { nodeUri: signerUri(77) }, update: signer, create: { nodeUri: signerUri(77), descrip: '', ...signer } });
  });
});

describe('what an answer is saved as', () => {
  const saved = async (view: string, sent: object) => {
    db.requestAnswer.findFirst.mockResolvedValue(null);
    db.testimonialRequest.findUnique.mockResolvedValue({ id: 1, view, subjectUri: 'https://example.org', subjectName: 'Example', expiresAt: null, createdById: null });
    const req: any = { params: { token: 'abc123' }, headers: { 'x-lt-request-key': 'k'.repeat(32) }, body: { words: 'They fixed our roof', name: 'Grace Hopper', ...sent } };
    await prepareAnswer(req, reply(), jest.fn());
    const { claim, stars, score } = req.body;
    return { claim, stars, score };
  };
  it.each([
    ['testimonial', { stars: 5 }, { claim: 'rated', stars: 5, score: 1 }],
    ['testimonial', { stars: 1 }, { claim: 'rated', stars: 1, score: -0.6 }],
    ['testimonial', {}, { claim: 'ENDORSES' }],
    ['testimonial', { stars: 0 }, { claim: 'ENDORSES' }],
    ['testimonial-nonprofit', { stars: 5 }, { claim: 'ENDORSES' }],
    ['endorsement', { stars: 5 }, { claim: 'ENDORSES' }],
  ])('%s with %o', async (view, sent, claim) => expect(await saved(view, sent)).toEqual(claim));
});

describe('an answer its signer corrects', () => {
  const was = { id: 77, subject: 'https://example.org/ada', claim: 'rated', statement: 'She shiped it', stars: 4, author: 'Grace Hoper', issuerId: null, claimAddress: null, sourceURI: signerUri(77), proof: '{"created":"2026-12-27T10:00:00.000Z"}' };
  const edge = { id: 5, startNodeId: 1, endNodeId: 2, label: 'subject', claimId: 77 };
  const correct = async (sent: object, { hold = 'asker-without-trust' as string | null, responses = 0, holdsKey = true } = {}) => {
    jest.clearAllMocks();
    const answer = { claimId: 77, requestId: 1, addsTo: null, signerKeyHash: 'k' };
    db.requestAnswer.findFirst.mockResolvedValue(holdsKey ? answer : null);
    db.testimonialRequest.findUnique.mockResolvedValue({ id: 1, view: 'testimonial', subjectName: 'Ada' });
    db.claim.findUnique = jest.fn(async () => was);
    db.claim.count = jest.fn(async () => responses);
    db.claim.delete = jest.fn();
    db.image = { findMany: jest.fn(async () => []) };
    db.edge = { findMany: jest.fn(async () => [edge]), deleteMany: jest.fn(async () => ({ count: 1 })), createMany: jest.fn() };
    db.node.updateMany = jest.fn();
    db.uriEntity = { updateMany: jest.fn(), findUnique: jest.fn(async () => ({ name: 'x' })) };
    db.node.findFirst = jest.fn(async () => null);
    db.node.findUnique.mockResolvedValue({ name: 'Grace Hoper' });
    db.$queryRaw.mockResolvedValue(hold ? [{ reason: hold }] : []);
    const req: any = { params: { id: '77' }, headers: { 'x-lt-request-key': 'k'.repeat(32) }, body: sent };
    const res = reply();
    const next = jest.fn();
    await prepareCorrection(req, res, next);
    if (next.mock.calls.length) await createClaim(req, res);
    return res;
  };
  const status = (res: any) => res.status.mock.calls[0]?.[0];

  it('is signed again in the place of the one that was there, at the same address', async () => {
    const res = await correct({ words: 'She shipped it', name: 'Grace Hopper', stars: 5 });
    expect(status(res)).toBe(200);
    const [[signed, witness]] = (signWitnessedClaim as jest.Mock).mock.calls;
    const [[{ data }]] = db.claim.create.mock.calls;
    expect(signed).toMatchObject({ subject: was.subject, sourceURI: was.sourceURI, claim: 'rated', statement: 'She shipped it', stars: 5, score: 1, author: 'Grace Hopper' });
    expect(data).toMatchObject({ ...signed, id: 77, proof: '{}' });
    expect(witness).toMatchObject({ typedName: 'Grace Hopper', corrects: '2026-12-27T10:00:00.000Z' });
    expect(db.claim.delete.mock.invocationCallOrder[0]).toBeLessThan(db.claim.create.mock.invocationCallOrder[0]);
    expect(db.requestAnswer.create).not.toHaveBeenCalled();
  });
  it('keeps its place in the graph, with the new words and name', async () => {
    await correct({ words: 'She shipped it', name: 'Grace Hopper', stars: 5 });
    expect(db.edge.createMany).toHaveBeenCalledWith({ data: [edge] });
    expect(db.node.updateMany).toHaveBeenCalledWith({ where: { claimId: 77, entType: 'CLAIM' }, data: { name: 'rated', descrip: '5 out of 5\nShe shipped it' } });
    expect(db.node.upsert.mock.calls[0][0].update.name).toBe('Grace Hopper');
  });
  it('is the view’s own claim once its stars are taken back', async () => {
    await correct({ words: 'She shipped it', name: 'Grace Hopper' });
    expect(db.claim.create.mock.calls[0][0].data).toMatchObject({ claim: 'ENDORSES', stars: null, score: null });
  });
  it.each([
    ['held stays held', 'asker-without-trust', 1],
    ['shown stays shown', null, 0],
  ])('%s', async (_, hold, holds) => {
    await correct({ words: 'She shipped it', name: 'Grace Hopper' }, { hold });
    expect(db.$executeRaw).toHaveBeenCalledTimes(holds);
  });
  it.each([
    ['somebody else', 403, {}, { holdsKey: false }],
    ['nothing left to say', 400, { words: ' ' }, {}],
    ['words others have responded to', 409, {}, { responses: 1 }],
  ])('is refused: %s', async (_, code, sent, over) => {
    expect(status(await correct({ words: 'She shipped it', name: 'Grace Hopper', ...sent }, over))).toBe(code);
    expect(db.claim.delete).not.toHaveBeenCalled();
  });
});

describe('an asker who puts their name or link right', () => {
  const hash = keyHash('a'.repeat(32));
  const request = { id: 1, view: 'endorsement', subjectUri: 'https://example.org/adda', subjectName: 'Adda', ownerKeyHash: hash, expiresAt: null };
  const change = async (key: string, count = 1, privateAnswers: number[] = []) => {
    db.requestAnswer.findMany = jest.fn(async () => privateAnswers.map((claimId) => ({ claimId })));
    db.claim.findMany = jest.fn(async () => privateAnswers.map((id) => ({ id })));
    db.testimonialRequest.findUnique.mockResolvedValue(request);
    db.testimonialRequest.updateMany = jest.fn(async () => ({ count }));
    const res = reply();
    await changeRequest({ params: { token: 'abc123' }, headers: { 'x-lt-request-key': key }, body: { name: 'Ada', link: 'https://www.linkedin.com/in/ada' } } as any, res);
    return res;
  };
  it('keeps the link they sent', async () => {
    const res = await change('a'.repeat(32));
    expect(db.testimonialRequest.updateMany).toHaveBeenCalledWith({
      where: { id: 1, answers: { every: { claimId: { in: [] } } } },
      data: { subjectName: 'Ada', requesterName: 'Ada', subjectUri: 'https://www.linkedin.com/in/ada/' },
    });
    expect(res.json).toHaveBeenCalledWith({ name: 'Ada', link: 'https://www.linkedin.com/in/ada/' });
  });
  it('is not told of a private answer by being turned away', async () => {
    await change('a'.repeat(32), 1, [500000001]);
    expect(db.testimonialRequest.updateMany.mock.calls[0][0].where).toEqual({ id: 1, answers: { every: { claimId: { in: [500000001] } } } });
  });
  it('is turned away once there is a public answer, or without the key', async () => {
    expect((await change('a'.repeat(32), 0)).status).toHaveBeenCalledWith(409);
    expect((await change('b'.repeat(32))).status).toHaveBeenCalledWith(404);
  });
  it('gets no signature from someone who was shown the link as it was', async () => {
    db.requestAnswer.findFirst.mockResolvedValue(null);
    db.testimonialRequest.findUnique.mockResolvedValue({ ...request, subjectUri: 'https://example.org/ada' });
    const [res, next] = [reply(), jest.fn()];
    await prepareAnswer({ params: { token: 'abc123' }, headers: { 'x-lt-request-key': 'k'.repeat(32) }, body: { words: 'x', name: 'Grace', about: 'https://example.org/adda' } } as any, res, next);
    expect(res.status).toHaveBeenCalledWith(409);
    expect(next).not.toHaveBeenCalled();
  });
});

describe('deleting an answer', () => {
  it('takes what its signer added, and their name in the graph', async () => {
    db.claim.findUnique = jest.fn(async () => ({ id: 77, issuerId: null }));
    db.claim.delete = jest.fn();
    db.claim.deleteMany = jest.fn();
    db.edge = { deleteMany: jest.fn(async () => ({ count: 0 })) };
    db.node.deleteMany = jest.fn();
    db.requestAnswer.findFirst = jest.fn(async () => ({ claimId: 77 }));
    db.requestAnswer.findMany = jest.fn(async () => [{ claimId: 77 }, { claimId: 78 }]);
    db.requestAnswer.deleteMany = jest.fn();
    db.$transaction.mockImplementation((work: any) => Promise.all(work));
    const res = reply();
    await deleteClaim({ params: { id: '77' }, headers: { 'x-lt-request-key': 'k'.repeat(24) } } as any, res);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true, deletedClaimId: 77 }));
    expect(db.claim.deleteMany).toHaveBeenCalledWith({ where: { id: { in: [77, 78] } } });
    // Only the address made for this answer, and only when nothing else in the graph points at it.
    expect(db.node.deleteMany).toHaveBeenCalledWith({ where: { nodeUri: signerUri(77), edgesTo: { none: {} }, edgesFrom: { none: {} } } });
  });
});

describe('a page of the app served from here', () => {
  it('lets Google sign-in see the site and answer it', () => {
    const headers = new Map([['Content-Security-Policy', 'x'], ['Cross-Origin-Opener-Policy', 'same-origin'], ['Referrer-Policy', 'no-referrer']]);
    appPageHeaders({ removeHeader: (name: string) => headers.delete(name), set: (name: string, value: string) => headers.set(name, value) } as any);
    expect([...headers]).toEqual([['Referrer-Policy', 'strict-origin-when-cross-origin']]);
  });
});

describe('starting a Bluesky sign-in', () => {
  const start = async (cause: Error) => {
    authorize.mockRejectedValue(Object.assign(new Error('Failed to resolve identity'), { cause }));
    const res = reply();
    await atprotoAuthorize({ body: { handle: 'nobody.example' } } as any, res);
    return res.status.mock.calls[0][0];
  };
  it('tells a name nobody has from everything else', async () => {
    expect(await start(Object.assign(new Error(), { name: 'IdentityResolverError' }))).toBe(400);
    expect(await start(new Error('fetch failed'))).toBe(500);
  });
});
