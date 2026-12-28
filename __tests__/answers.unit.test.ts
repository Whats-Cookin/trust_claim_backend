// What an answer to a request link leaves behind: its claim, and its signer in the graph.
const db: any = {
  claim: { findFirst: jest.fn(async () => null), create: jest.fn(async ({ data }: any) => ({ ...data })) },
  node: { findUnique: jest.fn(), upsert: jest.fn() },
  requestAnswer: { create: jest.fn(), findFirst: jest.fn(async () => null) },
  testimonialRequest: { findUnique: jest.fn() },
  oidcClient: { findUnique: jest.fn(async () => null) },
  $queryRaw: jest.fn(async () => [{ id: BigInt(77) }]),
  $executeRaw: jest.fn(),
};
db.$transaction = jest.fn((work: any) => work(db));
jest.mock('../src/lib/prisma', () => ({ prisma: new Proxy({}, { get: (_, name) => db[name] }) }));
jest.mock('../src/lib/claimSigning', () => ({ signWitnessedClaim: jest.fn(async () => '{}') }));
jest.mock('../src/services/pipelineTrigger', () => ({ PipelineTrigger: { processClaim: jest.fn(async () => undefined) } }));
jest.mock('../src/services/atprotoPublisher', () => ({ AtprotoPublisher: { publishClaim: jest.fn(async () => undefined) } }));
const authorize = jest.fn();
jest.mock('../src/services/atprotoOAuth', () => ({ AtprotoOAuth: { authorize } }));

import { atprotoAuthorize } from '../src/api/authApi';
import { createClaim } from '../src/api/claims';
import { prepareAnswer } from '../src/api/requestViews';
import { signWitnessedClaim } from '../src/lib/claimSigning';
import { signerUri } from '../src/lib/requests';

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
