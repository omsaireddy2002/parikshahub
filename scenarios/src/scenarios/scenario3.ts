import { waitFor } from '../client';
import type { ScenarioContext } from '../runner';
import { applicantCount, batchProgressFor, progressNow, seedAndAllocate } from './cards-common';
import { count, resetNotifications, type ReportRow } from './notify-common';

/**
 * Scenario 3: "A centre with 900 candidates cancels three days before the exam.
 * They are moved without disturbing anyone else who does not need to move,
 * their admit cards are reissued, their old cards show as invalid, and each is
 * notified once."
 *
 *  1. Seed and allocate with about one centre per 900 candidates, so a centre
 *     holds about 900 (the centre closest to 900, or the largest at small scale).
 *  2. While the bulk admit card run is still going, cancel that centre.
 *  3. Only its candidates move (plus anyone renumbered within their own
 *     centre/shift to free a ground-floor seat); invariants 2 and 3 hold.
 *  4. Each moved candidate: exactly one valid new card (urgent, ahead of the
 *     bulk run), old QR INVALID with the reason, notified once per channel.
 *  5. Scoring's roster follows; re-deriving the cancellation gives the identical result.
 */
export const title = 'A centre cancels: only its candidates move, cards reissued urgently, old QR invalid, each notified once';

export async function run(ctx: ScenarioContext): Promise<void> {
  const { client, report } = ctx;
  await resetNotifications(client);
  const applicants = applicantCount(ctx);
  const centres = Math.max(10, Math.round(applicants / 900));
  const first = await seedAndAllocate(ctx, applicants, centres);
  report.step(`${first.allocatedCount} candidates allocated across ${centres} centres (including the demo candidates)`, first.allocatedCount >= applicants);
  // The run's cards are created by the AllocationCompleted consumer a moment after the run: wait for them.
  await batchProgressFor(client, first.runId);

  const load = (await client.centreLoad()).body.centres as { centreId: string; candidates: number }[];
  const target = [...load].sort((a, b) => Math.abs(a.candidates - 900) - Math.abs(b.candidates - 900) || a.centreId.localeCompare(b.centreId))[0];
  const before = await client.runSeats(first.runId);
  const oldCards = new Map([...(await client.allCards('PENDING')), ...(await client.allCards('GENERATED'))]);
  const bulkAtCancel = await progressNow(client);
  report.step(
    `cancelling ${target.centreId} (${target.candidates} candidates) while the bulk admit card run is at ${bulkAtCancel.generated}/${bulkAtCancel.total}`,
    target.candidates > 0,
  );

  const t0 = Date.now();
  const req = await client.cancelCentre(target.centreId, 'building declared unsafe after flooding (scenario 3)');
  if (req.status !== 202) throw new Error(`cancellation refused: ${JSON.stringify(req.body)}`);
  const done = await waitFor('the cancellation to be applied', async () => {
    const c = (await client.getCancellation(req.body.id)).body;
    return (c?.status === 'COMPLETED' || c?.status === 'FAILED') && c;
  }, 10 * 60_000);
  report.step(`cancellation applied in ${((Date.now() - t0) / 1000).toFixed(1)} s as run ${done.runId} derived from ${done.previousRunId}`, done.status === 'COMPLETED', done.summary);
  if (done.status !== 'COMPLETED') return;

  // ---- who moved ----
  const moves = await client.cancellationMoves(done.id);
  const after = await client.runSeats(done.runId);
  const movedIds = new Set(moves.map((m: any) => m.applicantId as string));
  const changed = [...before.keys()].filter((id) => before.get(id) !== after.get(id));
  const fromCentre = [...before.entries()].filter(([, s]) => s.startsWith(`${target.centreId}/`)).map(([id]) => id);
  const renumbered = moves.filter((m: any) => m.kind === 'SEAT_RENUMBERED');
  report.step(
    `all ${fromCentre.length} candidates of ${target.centreId} moved, and nobody else's seat changed (${renumbered.length} renumbered in their own centre and shift to free a ground-floor seat)`,
    changed.length === movedIds.size &&
      changed.every((id) => movedIds.has(id)) &&
      fromCentre.every((id) => movedIds.has(id) && !after.get(id)!.startsWith(`${target.centreId}/`)) &&
      renumbered.every((m: any) => m.toCentreId === m.fromCentreId && m.toShift === m.fromShift) &&
      after.size === before.size,
    { moved: movedIds.size, changed: changed.length, byPreference: done.summary.byPreferenceRank, shiftChanged: done.summary.shiftChanged },
  );

  // ---- cards: urgent, ahead of the bulk run ----
  const fresh = await waitFor('every moved candidate to have a generated new card', async () => {
    const gen = await client.allCards('GENERATED');
    const mine = [...movedIds].map((id) => gen.get(id));
    return mine.every((c, i) => c && c.cardId !== oldCards.get([...movedIds][i])?.cardId) && gen;
  }, 10 * 60_000);
  const cardSeconds = (Date.now() - t0) / 1000;
  const bulkNow = await progressNow(client);
  report.step(
    `${movedIds.size} new cards generated ${cardSeconds.toFixed(1)} s after the cancellation, on the urgent queue (bulk run still at ${bulkNow.generated}/${bulkNow.total})`,
    [...movedIds].every((id) => fresh.get(id)!.batchId === null),
    { urgent: movedIds.size, bulkPendingWhenDone: bulkNow.pending },
  );
  const sample = [...movedIds];
  const oldChecks = await Promise.all(sample.map((id) => client.verifyQr(oldCards.get(id)!.verifyUrl)));
  const newChecks = await Promise.all(sample.map((id) => client.verifyQr(fresh.get(id)!.verifyUrl)));
  report.step(
    `every moved candidate's old QR says INVALID with the reason; the new one says VALID at the new centre (${movedIds.size} checked)`,
    oldChecks.every((r) => r.body?.result === 'INVALID' && /cancelled|seat number changed/.test(r.body.reason)) &&
      newChecks.every((r, i) => r.body?.result === 'VALID' && !(moves.find((m: any) => m.applicantId === sample[i]).kind === 'CENTRE_CANCELLED' && r.body.centre.includes(`(${target.centreId})`))),
    { oldExample: oldChecks[0]?.body, newExample: newChecks[0]?.body },
  );

  // ---- notifications: once per channel ----
  const imported = await waitFor('notifications for every moved candidate', async () => {
    const r = (await client.notificationReport(done.id)).body;
    return r?.candidates?.total === movedIds.size && count(r.byChannel, { status: 'QUEUED' }) === 0 && r;
  }, 5 * 60_000);
  await new Promise((r) => setTimeout(r, 20_000)); // WhatsApp receipts arrive late
  await client.advanceClock(2 * 60_000 + 10_000); // SMS timeout: dropped SMS fall back to WhatsApp
  const final = await waitFor('every moved candidate to be reached', async () => {
    const r = (await client.notificationReport(done.id)).body;
    return r.candidates.reached === movedIds.size && r;
  }, 3 * 60_000).catch(async () => (await client.notificationReport(done.id)).body);
  const rows = final.byChannel as ReportRow[];
  const [sms, wa] = await Promise.all([client.vendorStats('sms'), client.vendorStats('whatsapp')]);
  report.step(
    `each moved candidate notified once: ${count(rows, { purpose: 'PRIMARY' })} primary notifications for ${movedIds.size} candidates, ${final.candidates.reached} reached, no duplicate on any channel`,
    count(rows, { purpose: 'PRIMARY' }) === movedIds.size && final.candidates.reached === movedIds.size && sms.body.duplicateSends === 0 && wa.body.duplicateSends === 0,
    { byChannel: rows, primaryWhenImported: count(imported.byChannel, { purpose: 'PRIMARY' }) },
  );

  // ---- scoring's roster and determinism ----
  const roster = await waitFor('scoring\'s roster to follow the new run', async () => {
    const r = await client.rosterPage();
    return r.body?.runId === done.runId && r.body;
  }, 5 * 60_000).catch(() => null);
  report.step('scoring\'s roster switched to the derived run through SeatsAssigned events', roster?.size === after.size, { runId: roster?.runId, size: roster?.size });
  const again = await client.rederiveCancellation(done.id);
  report.step('re-deriving from the same previous run and the same cancellation gives the identical result', again.body?.identical === true, again.body);
}
