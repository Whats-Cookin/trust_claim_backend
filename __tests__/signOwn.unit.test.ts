// The person who made an unsigned claim signs it: nobody else can, and nothing it says changes.
import crypto from 'crypto';
const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
process.env.SERVER_PRIVATE_KEY = privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
process.env.SERVER_PUBLIC_KEY = publicKey.export({ format: 'pem', type: 'spki' }).toString();
process.env.BASE_URL = 'https://live.linkedtrust.us';

const DID = 'did:plc:maker';
const db: any = { claim: { findUnique: jest.fn(), updateMany: jest.fn() }, userDid: { findUnique: jest.fn() }, user: { findUnique: jest.fn() } };
jest.mock('../src/lib/prisma', () => ({ prisma: new Proxy({}, { get: (_, name) => db[name] }) }));

import { canSignOwn, signOwn } from '../src/api/signOwn';
import { verifyClaimSignature } from '../src/lib/crypto';

const claim = {
  id: 5, subject: 'https://linkedtrust.us', claim: 'ACHIEVEMENT', object: null, statement: 'They built it', effectiveDate: new Date('2021-09-03'),
  sourceURI: 'https://bsky.app/profile/she.example', howKnown: 'SECOND_HAND', confidence: 1, stars: 0, amt: 0, score: null, aspect: null, unit: null,
  issuerId: 'https://live.linkedtrust.us/user/227', issuerIdType: 'URL', proof: null, lastUpdatedAt: new Date('2026-05-04'),
};
const maker = { id: 227, via: 'bluesky-oauth' };
const ask = async (handler: typeof signOwn, user: object, id = '5') => {
  const res: any = { code: 200 };
  res.status = (code: number) => ((res.code = code), res);
  res.set = () => res;
  res.json = (body: object) => ((res.body = body), res);
  await handler({ params: { id }, user } as any, res);
  return res;
};

beforeAll(() => ['log', 'error'].forEach((name) => jest.spyOn(console, name as 'log').mockImplementation(() => undefined)));
beforeEach(() => {
  db.claim.findUnique.mockResolvedValue({ ...claim });
  db.claim.updateMany.mockReset().mockResolvedValue({ count: 1 });
  db.userDid.findUnique.mockImplementation(async ({ where }: any) => (where.userId === 227 ? { userId: 227, did: DID, kind: 'bluesky' } : { userId: where.userId, did: `did:plc:${where.userId}`, kind: 'bluesky' }));
  db.user.findUnique.mockResolvedValue(null);
});

it('is signed by the account that made it, and says the same', async () => {
  expect((await ask(canSignOwn, maker)).body).toEqual({ account: 'Bluesky' });
  expect((await ask(signOwn, maker)).body).toEqual({ success: true, claim: { id: 5 } });
  const { where, data } = db.claim.updateMany.mock.calls[0][0];
  expect(where).toMatchObject({ id: 5, proof: null, issuerId: claim.issuerId });
  expect(Object.keys(data).sort()).toEqual(['issuerId', 'issuerIdType', 'lastUpdatedAt', 'proof']);
  expect(data.issuerId).toBe(DID);
  expect(JSON.parse(data.proof)).toMatchObject({ issuer: DID, authenticationMethod: 'bluesky-oauth', witness: { actor: DID, via: 'bluesky-oauth' } });
  expect(await verifyClaimSignature(claim, data.proof)).toBe(true);
  for (const changed of [{ statement: 'They built it all' }, { howKnown: 'FIRST_HAND' }, { sourceURI: 'https://example.org' }])
    expect(await verifyClaimSignature({ ...claim, ...changed }, data.proof)).toBe(false);
});

it.each([
  ['another account', { id: 1, via: 'google-oauth' }, {}],
  ['a session that does not say how it signed in', { id: 227 }, {}],
  ['nobody', undefined, {}],
  ['the maker, a second time', maker, { proof: '{}' }],
  ['anyone, when no account made it', maker, { issuerId: null }],
])('is not signed by %s', async (_, user, change) => {
  db.claim.findUnique.mockResolvedValue({ ...claim, ...change });
  expect((await ask(canSignOwn, user as object)).body).toEqual({ account: null });
  expect((await ask(signOwn, user as object)).code).toBe(403);
  expect(db.claim.updateMany).not.toHaveBeenCalled();
});

it('is left alone when it changed while it was being signed', async () => {
  db.claim.updateMany.mockResolvedValue({ count: 0 });
  expect((await ask(signOwn, maker)).code).toBe(409);
});
