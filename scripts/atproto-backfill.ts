/**
 * atproto-backfill.ts — publish every claim not yet on ATProto to the server account
 * (ATPROTO_HANDLE / ATPROTO_APP_PASSWORD), oldest first, at most --per-day records a day.
 * Each claim's at:// address is saved as soon as it is made: stop it any time, run it again to go on.
 * What it does is in src/services/atprotoBackfill.ts.
 *
 *   ts-node scripts/atproto-backfill.ts --dry-run        # counts, publishes nothing
 *   ts-node scripts/atproto-backfill.ts [--per-day 10000]
 */
import 'dotenv/config';
import { publishBackfill } from '../src/services/atprotoBackfill';
import { serverAgent } from '../src/services/atprotoPublisher';

const PDS_RECORDS_PER_DAY = 11_666;

function arg(flag: string): string | undefined {
  const i = process.argv.indexOf(flag);
  return i !== -1 ? process.argv[i + 1] : undefined;
}

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  const perDay = Number(arg('--per-day') ?? 10_000);
  if (!Number.isInteger(perDay) || perDay < 1 || perDay > PDS_RECORDS_PER_DAY) {
    throw new Error(`--per-day must be a whole number from 1 to ${PDS_RECORDS_PER_DAY}, the PDS's daily limit`);
  }
  const agent = dryRun ? undefined : await serverAgent();
  if (!dryRun && !agent) throw new Error('could not sign in: set ATPROTO_HANDLE and ATPROTO_APP_PASSWORD');
  if (agent) console.log(`publishing as ${agent.session.handle} (${agent.session.did})`);
  await publishBackfill({ dryRun, perDay, agent });
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err?.message ?? err);
    process.exit(1);
  });
