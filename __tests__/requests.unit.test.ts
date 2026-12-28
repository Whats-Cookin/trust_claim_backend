jest.mock('../src/lib/prisma', () => ({ prisma: {} }));
const trust = { canWrite: false };
jest.mock('../src/lib/trustScore', () => ({ trustScore: jest.fn(async () => trust) }));

import { holdForAnswer, keyHash, makeKey, signerUri, typedName, webLink } from '../src/lib/requests';
import { viewNamed, viewRoutes } from '../src/views';

describe('webLink', () => {
  it.each([
    ['linkedin.com/in/me', 'https://linkedin.com/in/me'],
    [' https://www.LinkedIn.com/in/me/?utm_source=share&utm_medium=ios ', 'https://www.linkedin.com/in/me/'],
    ['example.org', 'https://example.org'],
    ['http://example.org/a?b=1', 'http://example.org/a?b=1'],
  ])('reads %s', (typed, uri) => expect(webLink(typed)).toBe(uri));

  it.each(['', 'me', 'not a link', 'me@example.org', 'mailto:me@example.org', 'javascript:alert(1)', 'data:text/html,x', 'localhost:3000', null, 5])(
    'refuses %s',
    (typed) => expect(webLink(typed)).toBeNull()
  );
});

describe('typedName', () => {
  it.each([['  Ada   Lovelace ', 'Ada Lovelace'], ['محمد', 'محمد'], ['X Æ', 'X Æ']])('keeps %s', (typed, name) => expect(typedName(typed)).toBe(name));
  it.each(['', '   ', '123', 'win at http://x.example', 'www.x.example', 'a'.repeat(81), undefined])('refuses %s', (typed) => expect(typedName(typed)).toBeNull());
});

describe('keys', () => {
  it('hashes only a well-formed key', () => {
    expect(keyHash(makeKey())).toMatch(/^[0-9a-f]{64}$/);
    for (const bad of ['', 'short', 'x'.repeat(65), 'a key with spaces in it', undefined]) expect(keyHash(bad)).toBeNull();
  });
});

describe('holdForAnswer', () => {
  const request = (over: object) => ({ view: 'endorsement', requesterUri: null, createdById: null, ...over }) as any;
  it('holds an answer to someone nobody knows', async () => expect(await holdForAnswer(request({}))).toBe('asker-without-trust'));
  it('holds an answer to an account without trust, not to one with it', async () => {
    expect(await holdForAnswer(request({ createdById: 1 }))).toBe('asker-without-trust');
    trust.canWrite = true;
    expect(await holdForAnswer(request({ createdById: 1 }))).toBeNull();
  });
  it('leaves the older links as they are', async () => expect(await holdForAnswer(request({ view: null }))).toBeNull());
});

describe('views', () => {
  it('finds a view by its route only', () => {
    expect(viewRoutes).toContain('endorsement');
    expect(viewNamed('endorsement')).toMatchObject({ claim: 'ENDORSES', stars: false });
    expect(viewNamed('constructor')).toBeNull();
  });
  it('names a signer without naming a person', () => expect(signerUri(7)).toMatch(/\/claims\/7\?signer$/));
});
