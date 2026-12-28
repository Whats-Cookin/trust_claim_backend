// How much proof an account needs before it can post.
const proofs: Record<string, any> = {};
const db: any = {
  user: { findUnique: jest.fn(async ({ where }: any) => ({ authType: proofs[where.id]?.github ? 'GITHUB' : 'OAUTH' })) },
  userEmailProof: { findMany: jest.fn(async ({ where }: any) => (proofs[where.userId]?.email ? [{ method: 'google' }] : [])) },
  userDid: { findUnique: jest.fn(async () => null) },
  claim: { findMany: jest.fn(async ({ where }: any) => (where.subject.in.includes('user:302') ? [{ issuerId: 'user:5', claim: 'ENDORSES' }] : where.subject.in.includes('user:303') ? [{ issuerId: 'user:301', claim: 'ENDORSES' }] : [])) },
  $queryRaw: jest.fn(async () => []),
};
jest.mock('../src/lib/prisma', () => {
  const prisma = new Proxy({}, { get: (_, name) => db[name] });
  return { prisma, inside: prisma, opened: () => prisma, anyWithheld: async () => false };
});
jest.mock('../src/lib/oidc', () => ({ resolveTrustSignal: jest.fn(async () => null) }));
jest.mock('../src/lib/userIdentity', () => ({ userIssuerAliases: jest.fn(async (id: number) => [`user:${id}`]) }));
jest.mock('../src/api/identity', () => ({ findLinkedSubjects: jest.fn(async () => []) }));

import { forgetTrustScore, trustScore } from '../src/lib/trustScore';

beforeEach(() => {
  process.env.LT_TRUST_NEW_FROM = '300';
  [5, 299, 300, 301, 302, 303].forEach((id) => { proofs[id] = { email: true }; forgetTrustScore(id); });
});

it.each([
  ['an account from before posts with a verified email', 299, {}, 20, true],
  ['a new one does not', 300, {}, 25, false],
  ['a new one with GitHub as well does', 300, { github: true }, 25, true],
  ['a new one endorsed by someone trusted does', 302, {}, 25, true],
  ['another new one with only an email is no help', 303, {}, 25, false],
])('%s', async (_, id, more, threshold, canWrite) => {
  Object.assign(proofs[id], more);
  expect(await trustScore(id)).toMatchObject({ threshold, canWrite });
});

it('is one limit for everyone when no start is set', async () => {
  delete process.env.LT_TRUST_NEW_FROM;
  expect(await trustScore(300)).toMatchObject({ threshold: 20, canWrite: true });
});
