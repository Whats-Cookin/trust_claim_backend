jest.mock('../src/lib/prisma', () => ({
  inside: { claim: { findFirst: jest.fn().mockResolvedValue(null) } },
  prisma: { claim: { create: jest.fn().mockImplementation(({ data }) => ({ id: 1, ...data })) }, image: { create: jest.fn() } },
}));

import { AtprotoIndexer, pdsOf, reposWithClaims } from '../src/services/atprotoIndexer';
import { prisma } from '../src/lib/prisma';

const DID = 'did:plc:hcwfdlmprcc335oixyfsw7u3';
const PDS = 'https://chalciporus.us-west.host.bsky.network';
const json = (body: any, status = 200) => Promise.resolve({ ok: status < 400, status, json: () => Promise.resolve(body) });

describe('ATProto indexer backfill', () => {
  const fetchMock = jest.fn();
  beforeEach(() => {
    jest.clearAllMocks();
    (global as any).fetch = fetchMock;
  });

  it('finds the PDS in the DID document', async () => {
    fetchMock.mockReturnValueOnce(json({ service: [{ id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: PDS + '/' }] }));
    expect(await pdsOf(DID)).toBe(PDS);
    expect(fetchMock).toHaveBeenCalledWith(`https://plc.directory/${DID}`);
  });

  it('has no PDS for a DID method it cannot resolve', async () => {
    expect(await pdsOf('did:key:z6Mk')).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('lists records on the PDS, not the AppView, and imports them', async () => {
    fetchMock
      .mockReturnValueOnce(json({ service: [{ id: '#atproto_pds', serviceEndpoint: PDS }] }))
      .mockReturnValueOnce(json({
        cursor: 'c1',
        records: [{ uri: `at://${DID}/com.linkedclaims.claim/3n5v46gr7cc2k`, cid: 'bafy1', value: { subject: 'https://veida.ai', claimType: 'identity', statement: 'Verified dns identity: veida.ai' } }],
      }))
      .mockReturnValueOnce(json({ records: [] }));
    expect(await AtprotoIndexer.backfill(DID)).toBe(1);
    expect(fetchMock.mock.calls[1][0]).toMatch(new RegExp(`^${PDS}/xrpc/com.atproto.repo.listRecords\\?repo=`));
    expect((prisma.claim.create as jest.Mock).mock.calls[0][0].data).toMatchObject({
      subject: 'https://veida.ai', claim: 'identity', issuerId: DID, issuerIdType: 'DID',
      claimAddress: `at://${DID}/com.linkedclaims.claim/3n5v46gr7cc2k`,
    });
  });

  it('asks the relay for every repo that holds claims', async () => {
    fetchMock
      .mockReturnValueOnce(json({ repos: [{ did: 'did:plc:a' }, { did: 'did:plc:b' }], cursor: 'x' }))
      .mockReturnValueOnce(json({ repos: [] }));
    expect(await reposWithClaims()).toEqual(['did:plc:a', 'did:plc:b']);
    expect(fetchMock.mock.calls[0][0]).toContain('com.atproto.sync.listReposByCollection?collection=com.linkedclaims.claim');
  });
});
