import { placeholderPhotoPng } from '@pariksha/shared';
import { waitFor } from '../client';
import type { ScenarioContext } from '../runner';
import { allCards, applicantCount, batchProgressFor, progressNow, reportCardInvariants, seedAndAllocate, waitUntil } from './cards-common';

/**
 * Scenario 5: "A candidate updates their photo after their card was
 * generated. Only their card is regenerated, and it jumps ahead of the bulk
 * run."
 *
 * While a bulk batch is generating, pick a candidate whose card is already
 * GENERATED and upload a new photo. Measure how long until version + 1 is
 * GENERATED, check the bulk run still had cards pending at that moment (so it
 * really jumped the queue), that only that one card was superseded, and that
 * the old QR now says INVALID while the new one says VALID.
 */
export const title = 'Admit cards: a photo change regenerates one card, ahead of the bulk run';

export async function run(ctx: ScenarioContext): Promise<void> {
  const { client, report, rng } = ctx;
  const applicants = applicantCount(ctx);
  const run = await seedAndAllocate(ctx, applicants);
  const p0 = await batchProgressFor(client, run.runId);
  await waitUntil(client, 'some cards generated', (p) => p.generated >= Math.min(50, p.total), 30 * 60_000);

  // A candidate from this batch whose card is already generated.
  const firstPage = await client.listCards('GENERATED', undefined, 5000);
  const candidates = (firstPage.body.cards as { cardId: string; applicantId: string; version: number; verifyUrl: string; batchId: string }[]).filter(
    (c) => c.batchId === p0.batchId,
  );
  const old = candidates[rng.int(0, candidates.length - 1)];
  report.step('found a candidate whose card is already GENERATED', Boolean(old), { count: candidates.length });
  if (!old) return;

  const before = await progressNow(client);
  const t0 = Date.now();
  const put = await client.putPhoto(old.applicantId, placeholderPhotoPng(1000 + rng.int(0, 999)));
  report.step(
    `photo change creates version ${old.version + 1} as PENDING`,
    put.status === 200 && put.body.newCard?.version === old.version + 1,
    put.body,
  );

  const status = await waitFor(
    'regenerated card',
    async () => {
      const s = await client.getAdmitCard(old.applicantId);
      return s.body?.status === 'GENERATED' && s.body.version === old.version + 1 && s.body;
    },
    60_000,
  ).catch(() => null);
  const latencyMs = Date.now() - t0;
  const atDone = await progressNow(client);
  report.step(`version ${old.version + 1} generated ${latencyMs} ms after the photo change`, status !== null && latencyMs < 15_000, { latencyMs });
  report.step(
    `it jumped ahead: the bulk run still had ${atDone.pending} of ${atDone.total} cards pending (${before.pending} when the photo changed)`,
    atDone.pending > 0,
    { before, atDone },
  );

  const oldQr = await client.verifyQr(old.verifyUrl);
  report.step('the old card\'s QR code now says INVALID (superseded)', oldQr.body?.result === 'INVALID' && /replaced/.test(oldQr.body?.reason ?? ''), oldQr.body);

  const current = (await allCards(client, 'GENERATED')).find((c) => c.applicantId === old.applicantId);
  const newQr = current ? await client.verifyQr(current.verifyUrl) : null;
  report.step('the new card\'s QR code says VALID', newQr?.body?.result === 'VALID' && current?.version === old.version + 1, newQr?.body);

  const done = await waitUntil(client, 'bulk run finished', (p) => p.pending === 0, 120 * 60_000);
  report.step(`only that one card was superseded in the batch (${done.ended})`, done.ended === 1, done);
  report.step('the bulk run still finished with every card generated', done.generated + done.ended === done.total && done.failed === 0, done);
  await reportCardInvariants(ctx, 'after the bulk run');
}
