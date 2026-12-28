// What a claim's page is called and what a search result or a link preview says about it.
// Every word comes from the claim itself.

import { shortLink } from './requests';

export interface MetaClaim {
  id: number;
  subject: string;
  claim: string;
  object: string | null;
  statement: string | null;
  stars: number | null;
  amt: number | null;
  unit: string | null;
}
export interface Meta { title: string; description: string }

const oneLine = (text: string) => text.replace(/^[>\s]+|\s*[\r\n]+[>\s]*/g, ' ').replace(/\s+/g, ' ').trim();
/** Cut at a word. */
export function cut(text: string, most: number): string {
  const line = oneLine(text);
  if (line.length <= most) return line;
  const part = line.slice(0, most - 1);
  return `${part.slice(0, Math.max(part.lastIndexOf(' '), most * 0.6)).replace(/[\s,.;:–-]+$/, '')}…`;
}

const bare = (uri: string) => shortLink(uri.trim().replace(/[?#].*$/, ''));
/** A stored name that is a piece of the address or a claim type, and not a name. */
export const isJunkName = (known: string): boolean =>
  !known || /^[?#&/]|%[0-9a-f]{2}|^https?:|^\d+$|^(unknown|unknown resource|document)$/i.test(known) || /^[A-Z]+(_[A-Z]+)+$/.test(known) || /[?&]\w+=/.test(known);
/** The stored name, or the address without its tail when that is no name. */
export function tidyName(name: string | null | undefined, uri: string): string {
  const known = oneLine(name ?? '');
  return cut(isJunkName(known) ? bare(uri) || uri : known, 60);
}

const typeWords = (claim: string) => claim.replace(/_/g, ' ').toLowerCase().trim();
const amount = ({ amt, unit }: MetaClaim) => (amt ? `${amt.toLocaleString('en-US')}${unit ? ` ${unit}` : ''}` : '');

/** The number tells apart claims that say the same. `by`: who says it. `when`: the day it is about. */
export function claimMeta(claim: MetaClaim, about: string, by: string, when: string): Meta {
  const said = oneLine(claim.statement ?? '');
  const object = claim.object && !/^did:/.test(claim.object) ? bare(claim.object) : '';
  const stars = claim.stars ? `${claim.stars} out of 5` : '';
  const gist = said || [typeWords(claim.claim), object].filter(Boolean).join(' ') || stars;
  const facts = [stars, typeWords(claim.claim), amount(claim), by && by !== about ? by : '', when, `#${claim.id}`];
  return {
    title: `${about}: ${cut(gist, 70)}${amount(claim) ? `, ${amount(claim)}` : ''} (${when}) #${claim.id}`,
    description: [said ? cut(said, 200) : about, ...facts].filter(Boolean).join(' · '),
  };
}
