// A code sent to an email address and typed back shows that a signer can read mail there.
// Only the part after the @ is ever shown or put in a claim. The address and the code are
// kept as keyed hashes, for the limits and the check, and removed after a day.

import crypto from 'crypto';
import sharedDomains from 'free-email-domains';
import nodemailer from 'nodemailer';
import { prisma } from './prisma';
import { requireSecret } from './secrets';

const CODE_MINUTES = 10;
const MAX_TRIES = 5;
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
/** How many codes may go out. An address is somebody's inbox, whoever is asking. */
const LIMITS = { addressHour: 3, addressDay: 6, signerHour: 6 };

/** Mail that anyone can open an address with, beyond the free-email-domains list. */
const ALSO_SHARED = ['hey.com', 'mozmail.com', 'privaterelay.appleid.com'];
const SHARED = new Set([...sharedDomains, ...ALSO_SHARED]);
/** True when an address there says nothing about an organization. */
export const isSharedMail = (domain: string): boolean => SHARED.has(domain);

/** Mail settings, named as in our Django apps. Without them no code can be sent, and none is offered. */
export const canSendCodes = (): boolean => !!process.env.EMAIL_HOST && !!process.env.DEFAULT_FROM_EMAIL;

function transport() {
  const { EMAIL_HOST, EMAIL_PORT, EMAIL_HOST_USER, EMAIL_HOST_PASSWORD, EMAIL_USE_SSL, EMAIL_USE_TLS } = process.env;
  return nodemailer.createTransport({
    host: EMAIL_HOST,
    port: Number(EMAIL_PORT || 587),
    secure: EMAIL_USE_SSL === '1',
    requireTLS: EMAIL_USE_SSL !== '1' && EMAIL_USE_TLS !== '0',
    ignoreTLS: EMAIL_USE_TLS === '0',
    auth: EMAIL_HOST_USER ? { user: EMAIL_HOST_USER, pass: EMAIL_HOST_PASSWORD } : undefined,
    connectionTimeout: 15000,
    greetingTimeout: 15000,
    socketTimeout: 15000,
  });
}

export interface Address { address: string; domain: string }

/** An email address as typed, or null. */
export function emailAddress(typed: unknown): Address | null {
  if (typeof typed !== 'string') return null;
  const m = /^([a-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64})@((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9])$/i.exec(typed.trim());
  if (!m || typed.length > 254) return null;
  return { address: `${m[1]}@${m[2].toLowerCase()}`, domain: m[2].toLowerCase() };
}

const keyed = (...parts: (string | number)[]): string =>
  crypto.createHmac('sha256', requireSecret('VERIFICATION_SECRET')).update(['email-code', ...parts].join('\n')).digest('hex');
/** The same inbox is the same hash: capitals and a +tag do not make another one. */
const inboxHash = ({ address, domain }: Address): string => keyed('address', `${address.split('@')[0].toLowerCase().replace(/\+.*$/, '')}@${domain}`);

export type Sent = 'sent' | 'too-many' | 'failed';

export async function sendCode(claimId: number, to: Address): Promise<Sent> {
  const now = Date.now();
  const since = (ms: number) => ({ gte: new Date(now - ms) });
  const addressHash = inboxHash(to);
  await prisma.emailCode.deleteMany({ where: { createdAt: { lt: new Date(now - DAY) } } });
  const [addressHour, addressDay, signerHour] = await Promise.all([
    prisma.emailCode.count({ where: { addressHash, createdAt: since(HOUR) } }),
    prisma.emailCode.count({ where: { addressHash, createdAt: since(DAY) } }),
    prisma.emailCode.count({ where: { claimId, createdAt: since(HOUR) } }),
  ]);
  if (addressHour >= LIMITS.addressHour || addressDay >= LIMITS.addressDay || signerHour >= LIMITS.signerHour) return 'too-many';

  const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
  const row = await prisma.emailCode.create({
    data: { claimId, addressHash, codeHash: keyed('code', claimId, addressHash, code), expiresAt: new Date(now + CODE_MINUTES * 60 * 1000) },
  });
  // A new code ends the ones before it.
  await prisma.emailCode.updateMany({ where: { claimId, id: { not: row.id }, usedAt: null }, data: { expiresAt: new Date(now) } });
  try {
    await transport().sendMail({
      from: process.env.DEFAULT_FROM_EMAIL,
      to: to.address,
      subject: `${code} is your code`,
      text: `Your code is ${code}\n\nType it on the page you left open. It works for ${CODE_MINUTES} minutes.\n\nIf you did not ask for a code, you can ignore this message.\n\nLinkedTrust\n`,
      headers: { 'Auto-Submitted': 'auto-generated' },
    });
    return 'sent';
  } catch (error: any) {
    // The mail server's own words can repeat the address, so only its code is logged.
    console.error('An email code did not go out:', error?.code, error?.responseCode ?? '');
    await prisma.emailCode.update({ where: { id: row.id }, data: { expiresAt: new Date(now) } });
    return 'failed';
  }
}

export type Checked = 'right' | 'wrong' | 'over';

/** Checks a typed code. A right one is used up; a few wrong tries end it. */
export async function checkCode(claimId: number, from: Address, typed: unknown): Promise<Checked> {
  const addressHash = inboxHash(from);
  const row = await prisma.emailCode.findFirst({
    where: { claimId, addressHash, usedAt: null, expiresAt: { gt: new Date() } },
    orderBy: { id: 'desc' },
  });
  if (!row) return 'over';
  // Counted before it is compared, so tries made at the same moment all count.
  const counted = await prisma.emailCode.updateMany({ where: { id: row.id, tries: { lt: MAX_TRIES }, usedAt: null }, data: { tries: { increment: 1 } } });
  if (!counted.count) return 'over';
  const digits = typeof typed === 'string' ? typed.replace(/\D/g, '') : '';
  const right = crypto.timingSafeEqual(Buffer.from(keyed('code', claimId, addressHash, digits)), Buffer.from(row.codeHash));
  if (!right) return row.tries + 1 >= MAX_TRIES ? 'over' : 'wrong';
  const used = await prisma.emailCode.updateMany({ where: { id: row.id, usedAt: null }, data: { usedAt: new Date() } });
  return used.count ? 'right' : 'over';
}
