// A letter put here before its author signed it: what is signed says so, and nothing says more.
const db: any = {
  claim: { findFirst: jest.fn(async () => null), create: jest.fn(async ({ data }: any) => ({ ...data })), delete: jest.fn() },
  edge: { findMany: jest.fn(async () => []), deleteMany: jest.fn(async () => ({ count: 0 })), createMany: jest.fn() },
  node: { findUnique: jest.fn(async () => null), upsert: jest.fn(), updateMany: jest.fn() },
  uriEntity: { updateMany: jest.fn() },
  image: { createMany: jest.fn() },
  requestAnswer: { create: jest.fn(), update: jest.fn() },
  oidcClient: { findUnique: jest.fn(async () => null) },
  $queryRaw: jest.fn(async () => [{ id: BigInt(77) }]),
  $executeRaw: jest.fn(async () => 1),
};
db.$transaction = jest.fn((work: any) => work(db));
jest.mock('../src/lib/prisma', () => {
  const prisma = new Proxy({}, { get: (_, name) => db[name] });
  return { prisma, inside: prisma, opened: () => prisma };
});
jest.mock('../src/lib/claimSigning', () => ({ signWitnessedClaim: jest.fn(async () => '{}') }));
jest.mock('../src/services/pipelineTrigger', () => ({ PipelineTrigger: { processClaim: jest.fn(async () => undefined) } }));
jest.mock('../src/services/atprotoPublisher', () => ({ AtprotoPublisher: { publishClaim: jest.fn(async () => undefined) } }));

import { createClaim } from '../src/api/claims';
import { signWitnessedClaim } from '../src/lib/claimSigning';
import { unsignedBy } from '../src/lib/piece';
import { serverDid } from '../src/lib/userIdentity';

const reply = () => {
  const res: any = { json: jest.fn() };
  res.status = jest.fn(() => res);
  return res;
};
const body = { subject: 'https://example.org/ada', claim: 'ENDORSES', howKnown: 'SECOND_HAND', author: 'Grace Hopper' };
const post = (req: object, sent: object = {}) => createClaim({ headers: {}, body: { ...body, ...sent }, ...req } as any, reply());
const witness = () => (signWitnessedClaim as jest.Mock).mock.calls[0][1];
const held = { requestId: 1, signerKeyHash: 'asker', hold: 'asker-without-trust' };

beforeAll(() => ['log', 'warn', 'error'].forEach((name) => jest.spyOn(console, name as 'log').mockImplementation(() => undefined)));
beforeEach(() => {
  db.claim.create.mockImplementation(async ({ data }: any) => ({ ...data }));
  db.claim.findFirst.mockResolvedValue(null);
  db.edge.findMany.mockResolvedValue([]);
  db.edge.deleteMany.mockResolvedValue({ count: 0 });
  db.$queryRaw.mockResolvedValue([{ id: BigInt(77) }]);
  db.$executeRaw.mockResolvedValue(1);
  db.$transaction.mockImplementation((work: any) => work(db));
  (signWitnessedClaim as jest.Mock).mockResolvedValue('{}');
});

it('names the author as somebody who did not make the claim', async () => {
  await post({ answering: { ...held, unsignedBy: 'Grace Hopper' } });
  expect(witness()).toMatchObject({ unsignedBy: 'Grace Hopper', actor: 'anonymous' });
  expect(witness()).not.toHaveProperty('typedName');
  expect(unsignedBy({ proof: JSON.stringify({ witness: { unsignedBy: 'Grace Hopper' } }) } as any)).toBe('Grace Hopper');
});
it('does not say that whoever vouches holds the key of the letter', async () => {
  await post({ answering: { ...held, addsTo: 77, vouches: true } }, { subject: 'https://example.org/claims/77', claim: 'VALIDATES', statement: 'I was there' });
  expect(witness()).toMatchObject({ typedName: 'Grace Hopper' });
  expect(witness()).not.toHaveProperty('signerOf');
  // Somebody unknown who vouches takes no hold away.
  expect(db.$executeRaw.mock.calls.filter(([sql]: any) => sql.join('').includes('DELETE FROM claim_holds') && !sql.join('').includes('client_id'))).toHaveLength(0);
});
it('becomes the letter of its author when they sign it, at the same address', async () => {
  await post({ answering: { ...held, signerKeyHash: 'author', takesOver: true, corrects: { id: 77, issuerId: null, proof: JSON.stringify({ created: '2026-12-28T00:00:00Z' }) } } });
  expect(db.claim.create.mock.calls[0][0].data.id).toBe(77);
  expect(db.requestAnswer.update).toHaveBeenCalledWith({ where: { claimId: 77 }, data: { signerKeyHash: 'author' } });
  expect(witness()).toMatchObject({ typedName: 'Grace Hopper' });
  expect(witness()).not.toHaveProperty('unsignedBy');
});
it('stays public when its author signs it: it has been out already', async () => {
  db.claim.create.mockClear();
  const res = reply();
  await createClaim({ headers: {}, body, answering: { ...held, exposure: 'PRIVATE', takesOver: true, corrects: { id: 77, issuerId: null, proof: null } } } as any, res);
  expect(res.status).toHaveBeenCalledWith(409);
  expect(db.claim.create).not.toHaveBeenCalled();
});
it('lets this server speak for itself on its own route alone', async () => {
  await post({ asServer: true }, { statement: 'Editor of a specification', sourceURI: 'https://example.org/spec', howKnown: 'WEB_DOCUMENT' });
  expect(db.claim.create.mock.calls[0][0].data.issuerId).toBe(serverDid());
  expect(witness()).toMatchObject({ actor: serverDid(), via: 'server-key' });
  db.claim.create.mockClear();
  await post({}, { asServer: true, statement: 'Said by nobody' });
  expect(db.claim.create).not.toHaveBeenCalled();
});
