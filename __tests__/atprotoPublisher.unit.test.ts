process.env.ATPROTO_HANDLE = 'server.test';
process.env.ATPROTO_APP_PASSWORD = 'not-a-password';

const createRecord = jest.fn();
const login = jest.fn();
jest.mock('@atproto/api', () => ({
  AtpAgent: class {
    session: any = null;
    com = { atproto: { repo: { createRecord } } };
    async login() {
      await login();
      this.session = { did: 'did:plc:server' };
    }
  },
}));
jest.mock('../src/lib/prisma', () => ({ prisma: { claim: { update: jest.fn() } } }));
jest.mock('../src/lib/exposure', () => ({ isAllPublic: jest.fn().mockResolvedValue(true) }));
jest.mock('../src/services/atprotoOAuth', () => ({ AtprotoOAuth: { getSession: jest.fn() } }));

import { prisma } from '../src/lib/prisma';
import { AtprotoOAuth } from '../src/services/atprotoOAuth';
import { AtprotoPublisher, forgetAgent } from '../src/services/atprotoPublisher';

const claim = { id: 7, subject: 'https://example.org', claim: 'rated', createdAt: new Date('2024-01-01'), claimAddress: null };
const uri = 'at://did:plc:server/com.linkedclaims.claim/a';

describe('publishing a claim as it is made', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    forgetAgent();
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
    createRecord.mockResolvedValue({ data: { uri } });
    login.mockResolvedValue(undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it('goes to the server account when the signer’s Bluesky sign-in has died', async () => {
    (AtprotoOAuth.getSession as jest.Mock).mockResolvedValue({ getTokenInfo: () => Promise.reject(new Error('revoked')) });
    await AtprotoPublisher.publishClaim(claim, 'did:plc:someone');
    expect(createRecord).toHaveBeenCalledWith(expect.objectContaining({ repo: 'did:plc:server' }));
    expect(prisma.claim.update).toHaveBeenCalledWith({ where: { id: 7 }, data: { claimAddress: uri } });
  });

  it('never throws: not when the record is refused, nor when the server cannot sign in', async () => {
    createRecord.mockRejectedValue(new Error('down'));
    await expect(AtprotoPublisher.publishClaim(claim)).resolves.toBeUndefined();
    forgetAgent();
    login.mockRejectedValue(new Error('bad password'));
    await expect(AtprotoPublisher.publishClaim(claim)).resolves.toBeUndefined();
    expect(prisma.claim.update).not.toHaveBeenCalled();
  });
});
