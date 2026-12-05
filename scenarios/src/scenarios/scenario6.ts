import type { ScenarioContext } from '../runner';
import { allCards, applicantCount, batchProgressFor, progressNow, reportCardInvariants, seedAndAllocate, waitUntil } from './cards-common';

/**
 * Scenario 6: "Thousands of candidates try to download admit cards while
 * generation is still running. They see where theirs is, and nothing falls
 * over."
 *
 * While a batch is generating, fire thousands of status requests (100 at a
 * time) for a random sample of candidates. Every request must succeed; a
 * PENDING card reports how many cards are ahead, a GENERATED card returns a
 * presigned download link (never the PDF itself).
 */
export const title = 'Admit cards: thousands of status requests during generation';

const REQUESTS = 5000;
const CONCURRENCY = 100;

export async function run(ctx: ScenarioContext): Promise<void> {
  const { client, report, rng } = ctx;
  const applicants = applicantCount(ctx);
  const run = await seedAndAllocate(ctx, applicants);
  const p0 = await batchProgressFor(client, run.runId);

  // Candidates in the batch (generated or not yet), and their real card ids.
  const batchCards = [...(await allCards(client, 'PENDING')), ...(await allCards(client, 'GENERATED'))].filter((c) => c.batchId === p0.batchId);
  const cardOf = new Map(batchCards.map((c) => [c.applicantId, c.cardId]));
  const sample = rng.sample([...cardOf.keys()], Math.min(1000, cardOf.size));
  let wrongCard = 0;

  const before = await progressNow(client);
  const latencies: number[] = [];
  const statuses: Record<string, number> = {};
  const errors: unknown[] = [];
  let pendingWithPosition = 0;
  let generatedWithUrl = 0;
  let next = 0;
  const t0 = Date.now();
  await Promise.all(
    Array.from({ length: CONCURRENCY }, async () => {
      while (next < REQUESTS) {
        const id = sample[next++ % sample.length];
        const t = Date.now();
        const r = await client.getAdmitCard(id, 10_000).catch((err) => ({ status: -1, body: String(err), timedOut: false }));
        latencies.push(Date.now() - t);
        const s = r.status === 200 ? r.body.status : `HTTP_${r.status}`;
        statuses[s] = (statuses[s] ?? 0) + 1;
        if (r.status !== 200 && errors.length < 5) errors.push(r);
        // The answer must be about this candidate's CURRENT card, not a stale one.
        if (r.status === 200 && r.body.cardId !== cardOf.get(id)) wrongCard++;
        if (s === 'PENDING' && typeof r.body.cardsAhead === 'number') pendingWithPosition++;
        if (s === 'GENERATED' && typeof r.body.downloadUrl === 'string' && r.body.downloadUrl.includes('X-Amz-Signature')) generatedWithUrl++;
      }
    }),
  );
  const seconds = (Date.now() - t0) / 1000;
  const after = await progressNow(client);
  latencies.sort((a, b) => a - b);
  const pct = (q: number) => latencies[Math.min(latencies.length - 1, Math.floor(q * latencies.length))];

  report.step(
    `${REQUESTS} status requests (${CONCURRENCY} at a time) in ${seconds.toFixed(1)}s: ${Math.round(REQUESTS / seconds)}/s, p50 ${pct(0.5)} ms, p95 ${pct(0.95)} ms, p99 ${pct(0.99)} ms`,
    errors.length === 0,
    { statuses, errors },
  );
  report.step('generation was still running during the burst', before.pending > 0 && after.pending > 0, { before, after });
  report.step(
    `every PENDING answer says how many cards are ahead (${pendingWithPosition}), every GENERATED one has a presigned link (${generatedWithUrl})`,
    pendingWithPosition === (statuses.PENDING ?? 0) && generatedWithUrl === (statuses.GENERATED ?? 0),
    statuses,
  );
  report.step('p95 latency under 1 second', pct(0.95) < 1000, { p95: pct(0.95) });
  report.step(`every answer is about the candidate's current card (${wrongCard} stale)`, wrongCard === 0, { wrongCard });
  report.step(
    `the burst saw cards still being generated (${statuses.PENDING ?? 0} PENDING answers)`,
    (statuses.PENDING ?? 0) > 0,
    statuses,
  );

  await waitUntil(client, 'bulk run finished', (p) => p.pending === 0, 120 * 60_000);
  await reportCardInvariants(ctx, 'after the bulk run');
}
