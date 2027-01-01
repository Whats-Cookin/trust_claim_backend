jest.mock('../src/lib/prisma', () => ({
  prisma: { claim: { count: jest.fn(), findMany: jest.fn(), update: jest.fn() } },
}));
jest.mock('../src/lib/claimHolds', () => ({ heldClaimIds: jest.fn().mockResolvedValue([3]) }));
jest.mock('../src/services/atprotoPublisher', () => ({
  ...jest.requireActual('../src/services/atprotoPublisher'),
  mayPublish: jest.fn().mockResolvedValue(true),
}));

import { prisma } from '../src/lib/prisma';
import { publishBackfill, waitFromHeaders } from '../src/services/atprotoBackfill';

const claim = (id: number) => ({ id, subject: `https://example.org/${id}`, claim: 'rated', confidence: 0.8, createdAt: new Date('2024-01-01'), claimAddress: null });
const DID = 'did:plc:server';

function setup(ids: number[]) {
  (prisma.claim.count as jest.Mock).mockResolvedValue(ids.length);
  (prisma.claim.findMany as jest.Mock).mockImplementation(({ where }) => Promise.resolve(ids.filter((id) => id > where.id.gt).map(claim)));
}

function fakeAgent(results: Array<() => any>) {
  const order: string[] = [];
  const createRecord = jest.fn().mockImplementation(async ({ record }) => {
    const next = results.shift()!;
    const out = next();
    order.push(`create ${record.claimUri}`);
    return out;
  });
  (prisma.claim.update as jest.Mock).mockImplementation(async ({ where, data }) => order.push(`save ${where.id} ${data.claimAddress}`));
  return { agent: { session: { did: DID }, com: { atproto: { repo: { createRecord } } } }, createRecord, order };
}

const ok = (rkey: string, headers: Record<string, string> = {}) => () => ({ data: { uri: `at://${DID}/com.linkedclaims.claim/${rkey}` }, headers });
const fail = (status: number, headers: Record<string, string> = {}) => () => { throw Object.assign(new Error('x'), { status, headers }); };

describe('ATProto publish backfill', () => {
  let clock: number;
  const sleeps: number[] = [];
  const opts = () => ({ perDay: 8640, log: () => {}, now: () => clock, sleep: async (ms: number) => { sleeps.push(ms); clock += ms; } });
  beforeEach(() => {
    jest.clearAllMocks();
    process.env.BASE_URL = process.env.FRONTEND_URL = 'https://live.linkedtrust.us';
    clock = 1_700_000_000_000;
    sleeps.length = 0;
  });

  it('publishes nothing on a dry run', async () => {
    setup([1, 2, 3]);
    const { agent, createRecord } = fakeAgent([]);
    const tally = await publishBackfill({ ...opts(), dryRun: true, agent });
    expect(createRecord).not.toHaveBeenCalled();
    expect(prisma.claim.update).not.toHaveBeenCalled();
    expect(tally).toEqual({ published: 2, skipped: 1, failed: 0 });
  });

  it('saves each address as soon as its record is made, oldest first, skipping held claims', async () => {
    setup([1, 2, 3]);
    const { agent, order, createRecord } = fakeAgent([ok('a'), ok('b')]);
    await publishBackfill({ ...opts(), dryRun: false, agent });
    expect(order).toEqual([
      'create https://live.linkedtrust.us/api/claim/1', `save 1 at://${DID}/com.linkedclaims.claim/a`,
      'create https://live.linkedtrust.us/api/claim/2', `save 2 at://${DID}/com.linkedclaims.claim/b`,
    ]);
    expect(createRecord.mock.calls[0][0].record.confidence).toBe('0.8');
    expect(prisma.claim.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { claimAddress: null, id: { gt: 0 } }, orderBy: { id: 'asc' } }));
  });

  it('keeps to the rate asked for', async () => {
    setup([1, 2]);
    const { agent } = fakeAgent([ok('a'), ok('b')]);
    await publishBackfill({ ...opts(), dryRun: false, agent });
    expect(sleeps).toEqual([10_000]); // 86,400 s / 8,640 a day
  });

  it('waits for the reset on 429, then goes on', async () => {
    setup([1]);
    const reset = String(clock / 1000 + 600);
    const { agent, createRecord } = fakeAgent([fail(429, { 'ratelimit-reset': reset, 'ratelimit-remaining': '0' }), ok('a')]);
    const tally = await publishBackfill({ ...opts(), dryRun: false, agent });
    expect(sleeps[0]).toBe(601_000);
    expect(createRecord).toHaveBeenCalledTimes(2);
    expect(tally.published).toBe(1);
  });

  it('leaves a refused claim unpublished and goes on', async () => {
    setup([1, 2]);
    const { agent } = fakeAgent([fail(400), ok('b')]);
    const tally = await publishBackfill({ ...opts(), dryRun: false, agent });
    expect(prisma.claim.update).toHaveBeenCalledTimes(1);
    expect(tally).toEqual({ published: 1, skipped: 0, failed: 1 });
  });

  it('will not run for real without a signed-in account', async () => {
    setup([1]);
    await expect(publishBackfill({ ...opts(), dryRun: false })).rejects.toThrow('not signed in');
  });

  it('waits when the PDS says the limit is near', () => {
    expect(waitFromHeaders({ 'ratelimit-remaining': '4', 'ratelimit-reset': '100' }, 40_000, false)).toBe(61_000);
    expect(waitFromHeaders({ 'ratelimit-remaining': '500', 'ratelimit-reset': '100' }, 40_000, false)).toBe(0);
    expect(waitFromHeaders(undefined, 0, true)).toBe(60_000);
  });
});
