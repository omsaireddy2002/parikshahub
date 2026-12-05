import { waitFor, type Client } from '../client';
import type { ScenarioContext } from '../runner';

/**
 * Scenario 2: "Allocation runs for 9 lakh applicants. No centre is overfilled,
 * every accessibility need is met, and running it again gives an identical
 * result."
 *
 * 1. Generate seeded demo data in allocation (450 centres, N ELIGIBLE
 *    applicants; dev route that bypasses payments, for scale testing only).
 * 2. Run allocation and check invariants 2 and 3.
 * 3. Run allocation again on the same data: same inputHash, same resultHash.
 *
 * --scale small (default): 20,000 applicants. --scale full: 9,00,000.
 */
export const title = 'Allocation: no centre overfilled, accessibility met, re-run identical';

const SIZES = { small: 20_000, full: 900_000 };

async function runToCompletion(client: Client, timeoutMs: number) {
  const started = await client.startAllocationRun();
  if (started.status !== 202) throw new Error(`could not start allocation run: ${started.status} ${JSON.stringify(started.body)}`);
  const runId: string = started.body.runId;
  const t0 = Date.now();
  const run = await waitFor(
    `allocation run ${runId} to finish`,
    async () => {
      const r = await client.getAllocationRun(runId);
      return (r.body?.status === 'COMPLETED' || r.body?.status === 'FAILED') && r.body;
    },
    timeoutMs,
  );
  return { run, seconds: Math.round((Date.now() - t0) / 100) / 10 };
}

export async function run(ctx: ScenarioContext): Promise<void> {
  const { client, report } = ctx;
  const applicants = SIZES[ctx.options.scale];
  const timeoutMs = ctx.options.scale === 'full' ? 30 * 60_000 : 3 * 60_000;

  const seeded = await client.seedAllocationData({ seed: ctx.seed, applicants, reset: true });
  report.step(`generate ${applicants.toLocaleString('en-IN')} eligible applicants and 450 centres (seed ${ctx.seed})`, seeded.status === 200, seeded);
  if (seeded.status !== 200) return;

  const first = await runToCompletion(client, timeoutMs);
  report.step(
    `first allocation run completes (${first.seconds}s)`,
    first.run.status === 'COMPLETED' && first.run.active === true,
    first.run.status === 'COMPLETED' ? undefined : first.run.summary,
  );
  if (first.run.status !== 'COMPLETED') return;

  report.step(
    'every eligible applicant is allocated',
    first.run.allocatedCount === first.run.eligibleCount && first.run.eligibleCount >= applicants,
    { eligible: first.run.eligibleCount, allocated: first.run.allocatedCount },
  );
  const byRank = first.run.summary?.byPreferenceRank;
  report.step(
    `outside-preference seats are counted and visible (${byRank?.outside ?? '?'} outside; ${byRank?.first ?? '?'} got preference 1)`,
    typeof byRank?.outside === 'number' && first.run.outsidePreferenceCount === byRank.outside,
    byRank,
  );

  // Invariants 2 and 3 on the first run, through the internal endpoint.
  const inv1 = await client.allocationInvariants();
  const failed1 = (inv1.body?.checks ?? []).filter((c: any) => !c.passed);
  report.step('invariants 2 and 3 hold after the first run', inv1.status === 200 && failed1.length === 0, failed1);

  const second = await runToCompletion(client, timeoutMs);
  report.step(`second allocation run on the same data completes (${second.seconds}s)`, second.run.status === 'COMPLETED', second.run.summary);
  report.step('second run saw the identical snapshot (same inputHash)', second.run.inputHash === first.run.inputHash, {
    first: first.run.inputHash,
    second: second.run.inputHash,
  });
  report.step('second run produced the identical allocation (same resultHash)', second.run.resultHash === first.run.resultHash, {
    first: first.run.resultHash,
    second: second.run.resultHash,
  });
  report.step('only the second run is now active', second.run.active === true);
}
