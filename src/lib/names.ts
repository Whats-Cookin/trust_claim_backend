// Who or what an address is, by name.

import { prisma } from './prisma';
import { isJunkName, tidyName } from './claimMeta';

const claimIdIn = (uri: string) => Number(/\/claims\/(\d{1,9})\/?$/.exec(uri)?.[1]) || 0;

export async function nameOf(uri: string, deep = true): Promise<string> {
  // A claim about a claim is about whoever that one is about.
  const inner = deep ? claimIdIn(uri) : 0;
  const claim = inner ? await prisma.claim.findUnique({ where: { id: inner }, select: { subject: true } }) : null;
  if (claim) return nameOf(claim.subject, false);
  const node = await prisma.node.findUnique({ where: { nodeUri: uri }, select: { name: true } });
  return tidyName(node?.name, uri);
}

/** The name a listing has for this address, unless it is not one. */
export const shownName = async (known: string | null | undefined, uri: string): Promise<string> =>
  known && !claimIdIn(uri) && !isJunkName(known.trim()) ? known : nameOf(uri);
