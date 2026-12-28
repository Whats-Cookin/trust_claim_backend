// Request links and the answers that come back on them. Nobody here needs an account:
//  - the token in the link lets a person answer,
//  - the asker's key brings them back to their answers,
//  - the signer's key, made on their own device, lets them add to their answer or take it down.
// Only hashes are stored.

import crypto from 'crypto';
import type { TestimonialRequest } from '@prisma/client';
import { trustScore } from './trustScore';
import { getBaseUrl } from './validators';

export const KEY_HEADER = 'x-lt-request-key';
const KEY_SHAPE = /^[\w-]{20,64}$/;

export const makeKey = (): string => crypto.randomBytes(16).toString('base64url');
export const hashKey = (key: string): string => crypto.createHash('sha256').update(key).digest('hex');
/** The hash of a well-formed key, or null. */
export const keyHash = (key: unknown): string | null => (typeof key === 'string' && KEY_SHAPE.test(key) ? hashKey(key) : null);

/** A claim's own address. */
export const claimUri = (id: number): string => `${getBaseUrl()}/claims/${id}`;
/**
 * The person who signed claim `id`, when they gave no identity of their own. It opens the claim and
 * names nobody. A query, not a fragment: the graph pipeline drops fragments, which would make the
 * signer and the claim one node.
 */
export const signerUri = (id: number): string => `${claimUri(id)}?signer`;

/**
 * What our own routes tell createClaim about a claim that answers a request.
 * It is set on the request object by a route handler, never read from a body.
 */
export interface Answering {
  requestId: number;
  signerKeyHash: string;
  /** Why the claim stays out of public listings, or null. */
  hold: string | null;
  /** The answer this claim adds to. Not set on the answer itself. */
  addsTo?: number;
  /** The claim links the answer's signer to the account they just signed in with. */
  sawSignIn?: boolean;
}

/**
 * An answer to someone we know nothing about keeps its address and works by link,
 * but stays out of feeds and listings until someone with trust stands behind it.
 */
export async function holdForAnswer(request: TestimonialRequest): Promise<string | null> {
  if (!request.view || request.requesterUri) return null;
  if (request.createdById && (await trustScore(request.createdById)).canWrite) return null;
  return 'asker-without-trust';
}

/** A web address from what a person typed ("linkedin.com/in/me"), or null. */
export function webLink(typed: unknown): string | null {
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
  // What a share button adds is not part of the address.
  for (const key of [...url.searchParams.keys()]) if (key.startsWith('utm_')) url.searchParams.delete(key);
  return url.pathname === '/' && !url.search && !url.hash ? url.origin : url.href;
}

/** A person's or an organization's name as typed, or null when it is not one. */
export function typedName(typed: unknown): string | null {
  if (typeof typed !== 'string') return null;
  const name = typed.replace(/[\p{C}\s]+/gu, ' ').trim();
  if (!name || name.length > 80 || !/\p{L}/u.test(name) || /:\/\/|www\./i.test(name)) return null;
  return name;
}

/** How a link reads on a page: linkedin.com/in/me */
export const shortLink = (uri: string): string => uri.replace(/^https?:\/\/(www\.)?/, '').replace(/\/$/, '');
