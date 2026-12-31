jest.mock('../src/lib/prisma', () => ({ prisma: {} }));
const trust = { canWrite: false };
jest.mock('../src/lib/trustScore', () => ({ trustScore: jest.fn(async () => trust) }));

import { holdForAnswer, keyHash, makeKey, signerUri, typedName } from '../src/lib/requests';
import { webLink } from '../src/lib/webLink';
import { canSendCodes, emailAddress, isSharedMail } from '../src/lib/emailCodes';
import { inkPicture } from '../src/lib/media';
import { quoted, savedAs, viewNamed, viewRoutes } from '../src/views';

describe('webLink: one address for one page', () => {
  const anyHost = async () => true;
  it.each([
    'linkedin.com/in/ada',
    'www.linkedin.com/in/ada/',
    'http://linkedin.com/in/ada/',
    'https://LinkedIn.com/in/Ada',
    'HTTPS://WWW.LINKEDIN.COM/in/ada',
    'uk.linkedin.com/in/ada',
    'https://www.linkedin.com/mwlite/in/ada',
    'https://www.linkedin.com/in/ada/details/experience/',
    'https://www.linkedin.com/in/ada?utm_source=share_via&utm_content=profile&utm_medium=member_ios',
    'https://www.linkedin.com/in/ada/?utm_source=share&utm_campaign=share_via&utm_content=profile&utm_medium=android_app',
    ' https://www.linkedin.com/in/ada?trk=public_profile#about ',
  ])('LinkedIn: %s', async (typed) => expect(await webLink(typed, anyHost)).toBe('https://www.linkedin.com/in/ada/'));

  it.each(['example.org/ada', 'www.example.org/ada/', 'http://Example.org/ada', 'https://EXAMPLE.org/ada/?utm_source=x&fbclid=1'])('elsewhere: %s', async (typed) =>
    expect(await webLink(typed, anyHost)).toBe('https://example.org/ada')
  );
  it('keeps what makes the page a different page', async () => {
    expect(await webLink('example.org/a?b=1&utm_source=x', anyHost)).toBe('https://example.org/a?b=1');
    expect(await webLink('github.com/Ada', anyHost)).toBe('https://github.com/Ada');
    expect(await webLink('https://example.org/', anyHost)).toBe('https://example.org');
  });
  it('writes a name in another script one way', async () => {
    const one = 'https://www.linkedin.com/in/%D9%85%D8%AD%D9%85%D8%AF/';
    for (const typed of ['linkedin.com/in/محمد', 'linkedin.com/in/%d9%85%d8%ad%d9%85%d8%af']) expect(await webLink(typed, anyHost)).toBe(one);
  });
  it('keeps www for a site that answers only there, however it was typed', async () => {
    const onlyWww = async (host: string) => host.startsWith('www.');
    for (const typed of ['ada.example', 'www.ada.example']) expect(await webLink(typed, onlyWww)).toBe('https://www.ada.example');
  });
  it.each(['', 'me', 'not a link', 'me@example.org', 'mailto:me@example.org', 'javascript:alert(1)', 'data:text/html,x', 'localhost:3000', null, 5])(
    'refuses %s',
    async (typed) => expect(await webLink(typed, anyHost)).toBeNull()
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
  it('gives stars to a business only', () =>
    expect(viewRoutes.filter((route) => viewNamed(route)!.stars)).toEqual(['testimonial'])
  );
  it('quotes a statement word for word, or gives all of it', () => {
    const said = 'We met in May. They fixed our roof in a day. It held.';
    expect(quoted(said, { from: 'They fixed', to: 'a day.' })).toBe('They fixed our roof in a day.');
    for (const none of [undefined, { from: 'Never said', to: 'a day.' }, { from: 'It held', to: 'a day.' }]) expect(quoted(said, none)).toBe(said);
  });
  it('names a signer without naming a person', () => expect(signerUri(7)).toMatch(/\/claims\/7\?signer$/));
});

describe('email', () => {
  it('reads an address and the part that shows', () => expect(emailAddress(' Ada.L+x@Mail.Example.ORG ')).toEqual({ address: 'Ada.L+x@mail.example.org', domain: 'mail.example.org' }));
  it.each(['ada', 'ada@example', 'a b@example.org', 'a@example.org\nBcc: b@example.org', 'a@example.org,b@example.org', '<a@example.org>', 'a@-x.org', undefined])('refuses %s', (typed) =>
    expect(emailAddress(typed)).toBeNull()
  );
  it('knows mail that anyone can have', () => {
    expect(['gmail.com', 'outlook.com', 'yahoo.fr', 'hey.com', 'mailinator.com'].filter((d) => !isSharedMail(d))).toEqual([]);
    expect(isSharedMail('example.org')).toBe(false);
  });
  it('offers no code without mail settings', () => {
    delete process.env.EMAIL_HOST;
    expect(canSendCodes()).toBe(false);
  });
});

describe('a drawn name', () => {
  it('becomes a picture cut to its ink', async () => {
    const picture = await inkPicture('M40.0 150.0Q80.0 20.0 120.0 100.0L300.0 60.0');
    expect(picture!.subarray(1, 4).toString()).toBe('PNG');
  });
  it.each(['', 'M1 1', 'M10 10L11 10', 'M0 0"/><script>', '<svg/>', 'M'.repeat(60001), null])('refuses %s', async (path) => expect(await inkPicture(path)).toBeNull());
});

describe('a business can ask for words only', () => {
  const view = viewNamed('testimonial')!;
  it('at the same address, saved under a name of its own', () => {
    const plain = view.withoutStars!;
    expect([view.stars, plain.stars, plain.route]).toEqual([true, false, 'testimonial']);
    expect(viewNamed(savedAs(plain))).toBe(plain);
    expect(viewRoutes.filter((route) => route === 'testimonial')).toHaveLength(1);
  });
  it('and only where there are stars to leave out', () => {
    for (const route of viewRoutes) expect(!!viewNamed(route)!.withoutStars).toBe(viewNamed(route)!.stars);
  });
});
