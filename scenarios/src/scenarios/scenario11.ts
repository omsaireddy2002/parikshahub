import type { ScenarioContext } from '../runner';
import { run as scenario10 } from './scenario10';

/**
 * Scenario 11: "A scoring worker crashes halfway through re-scoring."
 *
 * Scenario 10's flow, but while the revised key is being re-scored one
 * scoring worker container is SIGKILLed (Docker API, fault injection only).
 * A dev fault switch holds each chunk's transaction open for 2.5 s so the kill
 * lands mid-chunk. The killed worker's chunks roll back, BullMQ hands them to
 * the surviving worker after their lock expires, and the process still
 * reaches DONE: no sheet scored twice (unique key + invariant), none missed
 * (counts), normalisation identical to an independent recomputation.
 */
export const title = 'Re-scoring survives a scoring worker killed halfway';

export async function run(ctx: ScenarioContext): Promise<void> {
  try {
    await scenario10(ctx, { killWorker: true });
  } finally {
    await ctx.client.scoringFaults(0).catch(() => undefined);
  }
}
