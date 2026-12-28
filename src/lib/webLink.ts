// One address for one page, however it was typed or shared. A person's link is the subject of
// what is said about them, so the same person has to come out as the same text every time.
//
//   LinkedIn       https://www.linkedin.com/in/name/     LinkedIn's own form, and most of what we hold
//   anywhere else  https://example.org/page              no www, no slash at the end

import { promises as dns } from 'dns';

// What a share button or an ad adds. None of it is part of the page.
const SHARE_TAG = /^(utm_\w+|fbclid|gclid|gbraid|wbraid|igsh|igshid|mc_cid|mc_eid|ref_src|trk|trackingId|lipi|originalSubdomain)$/i;

const LOOKUP_MS = 2000;
const lookup = (host: string): Promise<boolean> =>
  Promise.race([dns.lookup(host).then(() => true, () => false), new Promise<boolean>((done) => setTimeout(() => done(false), LOOKUP_MS))]);

/** The name in a LinkedIn profile or company address. Capitals make no difference there. */
function linkedIn(url: URL): string | null {
  if (!/(^|\.)linkedin\.com$/.test(url.hostname)) return null;
  const m = /^(?:\/mwlite)?\/(in|company|school)\/([^/]+)/.exec(url.pathname);
  if (!m) return null;
  let name = m[2];
  try {
    name = encodeURIComponent(decodeURIComponent(name).toLowerCase());
  } catch {
    /* not decodable: kept as it came */
  }
  return `https://www.linkedin.com/${m[1]}/${name}/`;
}

/** The one address for what a person typed ("LinkedIn.com/in/me?utm_source=share"), or null. */
export async function webLink(typed: unknown, resolves: (host: string) => Promise<boolean> = lookup): Promise<string | null> {
  if (typeof typed !== 'string') return null;
  const text = typed.trim();
  if (!text || text.length > 500 || /\s/.test(text)) return null;
  let url: URL;
  try {
    url = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    return null;
  }
  if (url.username || url.password || !/\.[a-z0-9-]{2,}$/i.test(url.hostname)) return null;

  const profile = linkedIn(url);
  if (profile) return profile;

  for (const key of [...url.searchParams.keys()]) if (SHARE_TAG.test(key)) url.searchParams.delete(key);
  const bare = url.host.replace(/^www\./, '').replace(/\.$/, '');
  // A few sites answer only with www. Which one it is comes from the site, not from the typing.
  const host = !(await resolves(bare.split(':')[0])) && (await resolves(`www.${bare.split(':')[0]}`)) ? `www.${bare}` : bare;
  return `https://${host}${url.pathname.replace(/\/+$/, '')}${url.search}${url.hash}`;
}
