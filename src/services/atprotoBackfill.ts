/**
 * Publishes every claim not yet on ATProto to the server account, oldest (lowest id) first.
 *
 * Each claim's at:// address is saved the moment its record is made, so a stop or crash loses
 * nothing and a rerun goes on from where it was. Claims with any claimAddress are left alone: an
 * address is never overwritten. Held and private claims are not published (as when they are made).
 *
 * A Bluesky PDS allows an account 5,000 write points an hour and 35,000 a day, 3 points a create:
 * 1,666 records an hour, 11,666 a day. The run keeps to `perDay`, leaving room for the claims made
 * meanwhile, and waits for the reset when the PDS says the limit is near or reached.
 */

import { prisma } from '../lib/prisma';
import { heldClaimIds } from '../lib/claimHolds';
import { mapClaimToRecord, mayPublish } from './atprotoPublisher';

const COLLECTION = 'com.linkedclaims.claim';
const PAGE = 500;
const POINTS_PER_CREATE = 3;
const RETRIES = 5;

export interface BackfillOptions {
  dryRun: boolean;
  /** Records a day at most. */
  perDay: number;
  /** The signed-in server account; not needed for a dry run. */
  agent?: any;
  log?: (line: string) => void;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export interface BackfillTally { published: number; skipped: number; failed: number }

const defaultSleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

/** How long to wait, from the PDS's rate-limit headers, before writing again. 0 when there is room. */
export function waitFromHeaders(headers: Record<string, string> | undefined, nowMs: number, limited: boolean): number {
  const reset = Number(headers?.['ratelimit-reset']);
  const remaining = Number(headers?.['ratelimit-remaining']);
  const untilReset = Number.isFinite(reset) && reset > 0 ? Math.max(0, reset * 1000 - nowMs) + 1000 : 0;
  if (limited) return untilReset || 60_000;
  return Number.isFinite(remaining) && remaining < POINTS_PER_CREATE * 2 ? untilReset : 0;
}

export async function publishBackfill(opts: BackfillOptions): Promise<BackfillTally> {
  const log = opts.log ?? ((line: string) => console.log(`${new Date().toISOString()} ${line}`));
  const sleep = opts.sleep ?? defaultSleep;
  const now = opts.now ?? Date.now;
  const spacing = Math.ceil(86_400_000 / opts.perDay);
  if (!opts.dryRun && !opts.agent?.session) throw new Error('not signed in to the server account');

  const held = new Set(await heldClaimIds());
  const total = await prisma.claim.count({ where: { claimAddress: null } });
  log(`${total} claims without an address; ${opts.dryRun ? 'dry run, nothing is published' : `publishing at most ${opts.perDay} a day`}`);

  const tally: BackfillTally = { published: 0, skipped: 0, failed: 0 };
  let lastId = 0;
  let lastWrite = 0;
  for (;;) {
    const claims = await prisma.claim.findMany({ where: { claimAddress: null, id: { gt: lastId } }, orderBy: { id: 'asc' }, take: PAGE });
    if (!claims.length) break;
    for (const claim of claims) {
      lastId = claim.id;
      if (held.has(claim.id) || !(await mayPublish(claim))) {
        tally.skipped++;
        continue;
      }
      if (opts.dryRun) {
        tally.published++;
        continue;
      }
      const uri = await publishOne(claim, opts.agent, { log, sleep, now, spacing, lastWrite: () => lastWrite });
      lastWrite = now();
      if (!uri) {
        tally.failed++;
        continue;
      }
      await prisma.claim.update({ where: { id: claim.id }, data: { claimAddress: uri } });
      tally.published++;
      if (tally.published % 100 === 0) log(`claim ${claim.id}: ${tally.published} published, ${tally.skipped} skipped, ${tally.failed} failed of ${total}`);
    }
  }
  log(`done: ${tally.published} ${opts.dryRun ? 'would be published' : 'published'}, ${tally.skipped} skipped (held or private), ${tally.failed} failed`);
  return tally;
}

interface Pace { log: (line: string) => void; sleep: (ms: number) => Promise<void>; now: () => number; spacing: number; lastWrite: () => number }

/** One claim's record made on the server account: its at:// address, or null when it could not be. */
async function publishOne(claim: any, agent: any, pace: Pace): Promise<string | null> {
  const record = mapClaimToRecord(claim);
  for (let attempt = 1; attempt <= RETRIES; attempt++) {
    const due = pace.lastWrite() + pace.spacing - pace.now();
    if (due > 0) await pace.sleep(due);
    try {
      const result = await agent.com.atproto.repo.createRecord({ repo: agent.session.did, collection: COLLECTION, record });
      const wait = waitFromHeaders(result.headers, pace.now(), false);
      if (wait) {
        pace.log(`rate limit nearly reached, waiting ${Math.round(wait / 1000)}s`);
        await pace.sleep(wait);
      }
      return result.data.uri;
    } catch (err: any) {
      const status = err?.status;
      if (status === 429) {
        const wait = waitFromHeaders(err.headers, pace.now(), true);
        pace.log(`rate limited at claim ${claim.id}, waiting ${Math.round(wait / 1000)}s`);
        await pace.sleep(wait);
        attempt--; // a wait for the limit is not a failed try
        continue;
      }
      if (status && status >= 400 && status < 500) {
        pace.log(`claim ${claim.id} refused (${status} ${err?.error ?? ''} ${err?.message ?? ''}); left unpublished`);
        return null;
      }
      pace.log(`claim ${claim.id} try ${attempt} failed (${err?.message ?? err}); trying again`);
      await pace.sleep(Math.min(300_000, 5_000 * 2 ** attempt));
    }
  }
  pace.log(`claim ${claim.id} failed ${RETRIES} times; left unpublished, a rerun tries it again`);
  return null;
}
