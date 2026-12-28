// What an answer to a request link leaves behind: its claim, and its signer in the graph.
const db: any = {
  claim: { findFirst: jest.fn(async () => null), create: jest.fn(async ({ data }: any) => ({ ...data })) },
  node: { findUnique: jest.fn(), upsert: jest.fn() },
  requestAnswer: { create: jest.fn() },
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
import { createClaim, deleteClaim } from '../src/api/claims';
import { appPageHeaders } from '../src/api/testimonialRequests';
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
