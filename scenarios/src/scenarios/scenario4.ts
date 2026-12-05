import { dockerAvailable, killContainer, serviceContainers, startContainer } from '../docker';
import type { ScenarioContext } from '../runner';
import { allCards, applicantCount, batchProgressFor, progressNow, reportCardInvariants, seedAndAllocate, verifyAll, waitUntil } from './cards-common';

/**
 * Scenario 4: "Admit card generation for 9 lakh candidates runs in the
 * background. A worker is killed halfway, and the run finishes with no gaps
 * and no duplicates."
 *
 * Seeds data, allocates, and when about half the cards are generated, really
 * kills one admit-card worker container (SIGKILL through the Docker API:
 * fault injection only). The other worker(s) finish; BullMQ re-runs the
 * killed worker's chunk, which skips cards already done. Then: no gaps, no
 * duplicate current cards, every PDF exists in object storage, and every
 * card's QR code verifies as VALID.
 */
export const title = 'Admit cards: bulk generation survives a worker killed halfway';

export async function run(ctx: ScenarioContext): Promise<void> {
  const { client, report } = ctx;
  const applicants = applicantCount(ctx);

  if (!(await dockerAvailable())) {
    report.step('Docker API reachable for fault injection (mount /var/run/docker.sock)', false);
    return;
  }
  const workers = await serviceContainers('admit-card-worker');
  report.step(`at least 2 admit-card workers running (${workers.length})`, workers.length >= 2, workers);
  if (workers.length < 2) return;

  const run = await seedAndAllocate(ctx, applicants);
  report.step(`seed ${applicants.toLocaleString('en-IN')} applicants and allocate`, run.allocatedCount >= applicants, run);

  const started = Date.now();
  const p0 = await batchProgressFor(client, run.runId);
  // Candidates whose seat did not change keep their card, so new cards >= the freshly generated applicants;
  // 'every seat has a current card' is checked by the I8 invariants below.
  report.step(`a PENDING card is created for every newly seated candidate (${p0.total})`, p0.total >= applicants, p0);

  const victim = workers[0];
  const half = Math.floor(p0.total / 2);
  const atKill = await waitUntil(client, 'half the cards generated', (p) => p.generated >= half, 60 * 60_000);
  await killContainer(victim.id);
  report.step(`killed worker ${victim.name} (SIGKILL) at ${atKill.generated}/${atKill.total} generated`, true);

  try {
    const done = await waitUntil(client, 'all cards generated', (p) => p.pending === 0, 120 * 60_000);
    const seconds = Math.round((Date.now() - started) / 1000);
    report.step(
      `generation finished after the kill: ${done.generated}/${done.total} generated in ${seconds}s (~${done.ratePerSecond ?? '?'} cards/s overall)`,
      done.generated === done.total && done.failed === 0,
      done,
    );
  } finally {
    // Put the platform back the way we found it.
    await startContainer(victim.id).catch(() => undefined);
  }

  await reportCardInvariants(ctx, 'after the run');

  const generated = await allCards(client, 'GENERATED');
  const batchCards = generated.filter((c) => c.batchId === p0.batchId);
  report.step(`exactly one GENERATED card per candidate in the batch (${batchCards.length})`, batchCards.length === p0.total && new Set(batchCards.map((c) => c.applicantId)).size === batchCards.length);

  const verified = await verifyAll(client, generated.map((c) => c.verifyUrl));
  report.step(
    `every current card's QR code verifies as VALID (${generated.length} scanned)`,
    (verified.results.VALID ?? 0) === generated.length,
    verified,
  );

  const final = await progressNow(client);
  report.step('no card left failed or pending', final.pending === 0 && final.failed === 0, final);
}
