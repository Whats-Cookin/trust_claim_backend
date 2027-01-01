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
 *
 * keepPublishing runs this inside the server for as long as it is up, when ATPROTO_PUBLISH_ALL=true: what
 * failed to go out when it was made, or was made by a path that doesn't publish, goes out soon after.
 */

import { prisma } from '../lib/prisma';
import { heldClaimIds } from '../lib/claimHolds';
import { forgetAgent, mapClaimToRecord, mayPublish, serverAgent } from './atprotoPublisher';

const COLLECTION = 'com.linkedclaims.claim';
const PAGE = 500;
const POINTS_PER_CREATE = 3;
const RETRIES = 5;
// A claim this new may be on its way out by itself (AtprotoPublisher.publishClaim).
const SETTLE_MS = 2 * 60_000;
// The PDS does not take the sign-in: nothing is wrong with the claim.
const SIGN_IN_ERRORS = ['ExpiredToken', 'InvalidToken', 'AuthMissing', 'AuthenticationRequired', 'AccountTakedown', 'AccountDeactivated'];

export interface BackfillOptions {
  dryRun: boolean;
  /** Records a day at most. */
  perDay: number;
  /** The signed-in server account; not needed for a dry run. */
  agent?: any;
  log?: (line: string) => void;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** Only claims made since then. */
  since?: Date;
  /** Only claims with a higher id. */
  afterId?: number;
  /** Stop after looking at this many. */
  limit?: number;
  /** Claims not to try again; those the PDS refuses are added. */
  refused?: Set<number>;
}

export interface BackfillTally { published: number; skipped: number; failed: number }
/** Where a run with a limit stopped; null when it came to the end. */
export type BackfillResult = BackfillTally & { stoppedAt: number | null };

const defaultSleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

/** How long to wait, from the PDS's rate-limit headers, before writing again. 0 when there is room. */
export function waitFromHeaders(headers: Record<string, string> | undefined, nowMs: number, limited: boolean): number {
  const reset = Number(headers?.['ratelimit-reset']);
  const remaining = Number(headers?.['ratelimit-remaining']);
  const untilReset = Number.isFinite(reset) && reset > 0 ? Math.max(0, reset * 1000 - nowMs) + 1000 : 0;
  if (limited) return untilReset || 60_000;
  return Number.isFinite(remaining) && remaining < POINTS_PER_CREATE * 2 ? untilReset : 0;
}

export async function publishBackfill(opts: BackfillOptions): Promise<BackfillResult> {
  const log = opts.log ?? ((line: string) => console.log(`${new Date().toISOString()} ${line}`));
  const sleep = opts.sleep ?? defaultSleep;
  const now = opts.now ?? Date.now;
  const spacing = Math.ceil(86_400_000 / opts.perDay);
  if (!opts.dryRun && !opts.agent?.session) throw new Error('not signed in to the server account');

  const held = new Set(await heldClaimIds());
  const refused = opts.refused ?? new Set<number>();
  const unpublished = { claimAddress: null, createdAt: { lt: new Date(now() - SETTLE_MS), ...(opts.since && { gte: opts.since }) } };
  const total = await prisma.claim.count({ where: unpublished });
  log(`${total} claims without an address; ${opts.dryRun ? 'dry run, nothing is published' : `publishing at most ${opts.perDay} a day`}`);

  const tally: BackfillTally = { published: 0, skipped: 0, failed: 0 };
  let lastId = opts.afterId ?? 0;
  let lastWrite = 0;
  let seen = 0;
  let stoppedAt: number | null = null;
  for (;;) {
    const take = Math.min(PAGE, (opts.limit ?? Infinity) - seen);
    if (take <= 0) {
      stoppedAt = lastId;
      break;
    }
    const claims = await prisma.claim.findMany({ where: { ...unpublished, id: { gt: lastId } }, orderBy: { id: 'asc' }, take });
    if (!claims.length) break;
    seen += claims.length;
    for (const listed of claims) {
      const { id } = listed;
      lastId = id;
      if (refused.has(id) || held.has(id) || !(await mayPublish(listed))) {
        tally.skipped++;
        continue;
      }
      if (opts.dryRun) {
        tally.published++;
        continue;
      }
      const due = lastWrite + spacing - now();
      if (due > 0) await sleep(due);
      // As it is now: since it was listed it can have gone out, been made private or been deleted.
      const claim = await prisma.claim.findFirst({ where: { id, claimAddress: null } });
      if (!claim || !(await mayPublish(claim))) {
        tally.skipped++;
        continue;
      }
      const uri = await publishOne(claim, opts.agent, { log, sleep, now, refused });
      lastWrite = now();
      if (!uri) {
        tally.failed++;
        continue;
      }
      try {
        await prisma.claim.update({ where: { id }, data: { claimAddress: uri } });
      } catch (err: any) {
        refused.add(id); // it is out: not a second time
        log(`claim ${id} is published as ${uri}, but that could not be saved (${err?.message ?? err})`);
        tally.failed++;
        continue;
      }
      tally.published++;
      if (tally.published % 100 === 0) log(`claim ${id}: ${tally.published} published, ${tally.skipped} skipped, ${tally.failed} failed of ${total}`);
    }
  }
  log(`done: ${tally.published} ${opts.dryRun ? 'would be published' : 'published'}, ${tally.skipped} skipped, ${tally.failed} failed`);
  return { ...tally, stoppedAt };
}

interface Pace { log: (line: string) => void; sleep: (ms: number) => Promise<void>; now: () => number; refused: Set<number> }

/** One claim's record made on the server account: its at:// address, or null when it could not be. */
async function publishOne(claim: any, agent: any, pace: Pace): Promise<string | null> {
  const record = mapClaimToRecord(claim);
  for (let attempt = 1; attempt <= RETRIES; attempt++) {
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
      if (status === 401 || SIGN_IN_ERRORS.includes(err?.error)) throw err;
      if (status && status >= 400 && status < 500) {
        pace.refused.add(claim.id);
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

const PER_DAY = 10_000;
const BATCH = 50;
const REST_MS = 5 * 60_000;
const DAY_MS = 86_400_000;

/** One round: the last day's claims first, then the next few of all the others. Where the next round goes on from. */
export async function publishRound(agent: any, afterId: number, refused: Set<number>, log: (line: string) => void): Promise<number | null> {
  const common = { dryRun: false, perDay: PER_DAY, agent, refused, log };
  await publishBackfill({ ...common, since: new Date(Date.now() - DAY_MS) });
  return (await publishBackfill({ ...common, afterId, limit: BATCH })).stoppedAt;
}

/** Runs beside the server and never stops it: whatever goes wrong is logged, and tried again after a rest. */
export async function keepPublishing(): Promise<void> {
  if (process.env.ATPROTO_PUBLISH_ALL !== 'true') return;
  if (!process.env.ATPROTO_HANDLE || !process.env.ATPROTO_APP_PASSWORD) {
    console.log('ATProto: ATPROTO_PUBLISH_ALL is on, but ATPROTO_HANDLE and ATPROTO_APP_PASSWORD are not set');
    return;
  }
  const refused = new Set<number>();
  const log = (line: string) => {
    if (!/^(done: 0 published, \d+ skipped, 0 failed|\d+ claims without)/.test(line)) console.log(`ATProto: ${line}`);
  };
  let afterId = 0;
  for (;;) {
    let more = false;
    try {
      const agent = await serverAgent();
      if (agent) {
        const stoppedAt = await publishRound(agent, afterId, refused, log);
        afterId = stoppedAt ?? 0;
        more = stoppedAt !== null;
      }
    } catch (err: any) {
      forgetAgent();
      console.error('ATProto: publishing stopped, trying again in a few minutes:', err?.message ?? err);
    }
    if (!more) await defaultSleep(REST_MS);
  }
}
