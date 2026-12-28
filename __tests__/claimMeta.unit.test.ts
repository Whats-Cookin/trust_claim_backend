// What a claim's page is called in a search result and in a link's preview.
import { claimMeta, cut, tidyName } from '../src/lib/claimMeta';

const claim = { id: 7, subject: 'https://example.org/ada', claim: 'rated', object: null, statement: null, stars: null, amt: null, unit: null };

it.each([
  ['a name', 'Ada Lovelace', 'https://example.org/ada', 'Ada Lovelace'],
  ['no name', null, 'https://www.example.org/ada/', 'example.org/ada'],
  ['a piece of the address', '?lipi=urn%3Ali%3Apage', 'https://www.linkedin.com/in/ada/?lipi=urn%3Ali%3Apage', 'linkedin.com/in/ada'],
  ['a claim type', 'COMMITS_TO', 'https://example.org/x', 'example.org/x'],
  ['a name in capitals', 'JREAS', 'https://example.org/x', 'JREAS'],
])('tidies %s', (_, name, uri, tidy) => expect(tidyName(name, uri)).toBe(tidy));

it('is made of what the claim says', () => {
  expect(claimMeta({ ...claim, statement: '> She shipped it\r\n> on time', stars: 5 }, 'Ada', 'Grace', '1 May 2026')).toEqual({
    title: 'Ada: She shipped it on time (1 May 2026) #7',
    description: 'She shipped it on time · 5 out of 5 · rated · Grace · 1 May 2026 · #7',
  });
});
it('says what it is when it has no words', () => {
  const { title, description } = claimMeta({ ...claim, claim: 'funds_for_purpose', amt: 1600, unit: 'USD' }, 'Coop', 'Coop', '1 May 2026');
  expect(title).toBe('Coop: funds for purpose, 1,600 USD (1 May 2026) #7');
  expect(description).toBe('Coop · funds for purpose · 1,600 USD · 1 May 2026 · #7');
});
it('cuts at a word', () => expect(cut('one two three four', 12)).toBe('one two…'));
