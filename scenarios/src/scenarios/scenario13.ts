import { waitFor } from '../client';
import type { ScenarioContext } from '../runner';
import { count, publishFresh, resetNotifications, waitNotificationsImported, type ReportRow } from './notify-common';
import { sheetCount } from './scoring-common';

/**
 * Scenario 13: when results go live, every candidate is told, within the
 * limits of the vendors (SMS 100/s, ~2% silently dropped; WhatsApp reliable
 * but late receipts).
 *
 *  1. Publish a result for N candidates (default 20,000) and move the clock to the minute.
 *  2. Notifications sends 13% by SMS (global limit 80/s) and the rest by WhatsApp.
 *     Measure how long each channel takes.
 *  3. Wait for receipts. SMS without a receipt are presumed dropped once the
 *     SMS timeout passes (clock moved): WhatsApp fallback, never an SMS resend.
 *  4. Every candidate reached on at least one channel; no duplicates per
 *     channel; SMS vendor limit never exceeded; extrapolate to 9 lakh.
 */
export const title = 'Every candidate notified when results go live, within vendor limits, with fallback for dropped SMS';

const SMS_TIMEOUT_MS = 2 * 60_000;

export async function run(ctx: ScenarioContext): Promise<void> {
  const { client, report } = ctx;
  await resetNotifications(client);
  const published = await publishFresh(ctx, sheetCount(ctx));
  const { revisionId, candidates } = published;
  await waitNotificationsImported(client, revisionId);

  // ---- sending: how long until each channel's primary messages are all with the vendor ----
  const done: Partial<Record<'SMS' | 'WHATSAPP', number>> = {};
  let rows: ReportRow[] = [];
  await waitFor('every primary notification to be sent', async () => {
    rows = (await client.notificationReport(revisionId)).body.byChannel;
    for (const ch of ['SMS', 'WHATSAPP'] as const) {
      if (done[ch] === undefined && count(rows, { channel: ch, purpose: 'PRIMARY' }) > 0 && count(rows, { channel: ch, purpose: 'PRIMARY', status: 'QUEUED' }) === 0) {
        done[ch] = (Date.now() - published.liveAt) / 1000;
      }
    }
    return done.SMS !== undefined && done.WHATSAPP !== undefined;
  }, 30 * 60_000);
  const smsPrimary = count(rows, { channel: 'SMS', purpose: 'PRIMARY' });
  const waPrimary = count(rows, { channel: 'WHATSAPP', purpose: 'PRIMARY' });
  report.step(
    `${candidates} candidates: ${smsPrimary} by SMS (${((100 * smsPrimary) / candidates).toFixed(1)}%), ${waPrimary} by WhatsApp; one primary notification each`,
    smsPrimary + waPrimary === candidates,
    { smsPrimary, waPrimary },
  );
  const smsRate = smsPrimary / done.SMS!;
  const waRate = waPrimary / done.WHATSAPP!;
  report.step(
    `all sent: SMS in ${done.SMS!.toFixed(1)} s (${smsRate.toFixed(0)}/s), WhatsApp in ${done.WHATSAPP!.toFixed(1)} s (${waRate.toFixed(0)}/s), from the minute results went live`,
    true,
  );

  // ---- receipts ----
  // Every message the vendors did not drop is DELIVERED (from notifications' own records).
  const smsStats = (await client.vendorStats('sms')).body;
  const dropped = smsStats.dropped as number;
  await waitFor('every receipt the vendors will send to arrive', async () => {
    rows = (await client.notificationReport(revisionId)).body.byChannel;
    return count(rows, { channel: 'SMS', purpose: 'PRIMARY', status: 'DELIVERED' }) === smsPrimary - dropped && count(rows, { channel: 'WHATSAPP', purpose: 'PRIMARY', status: 'DELIVERED' }) === waPrimary;
  }, 3 * 60_000);
  report.step(`receipts arrived for every SMS but the ${dropped} the vendor silently dropped (no receipt, no error), and for every WhatsApp message (late)`, dropped > 0 || smsPrimary < 50, { dropped });

  // ---- SMS timeout passes (controllable clock): WhatsApp fallback for the dropped ones ----
  await client.advanceClock(SMS_TIMEOUT_MS + 10_000);
  const final = await waitFor('every candidate to be reached', async () => {
    const r = (await client.notificationReport(revisionId)).body;
    return r.candidates.reached === candidates && r;
  }, 5 * 60_000).catch(async () => (await client.notificationReport(revisionId)).body);
  rows = final.byChannel;
  const waFallbackDelivered = count(rows, { channel: 'WHATSAPP', purpose: 'FALLBACK', status: 'DELIVERED' });
  report.step(
    `after the ${SMS_TIMEOUT_MS / 60_000}-minute SMS timeout, the ${dropped} dropped SMS were presumed lost and those candidates reached by WhatsApp (${waFallbackDelivered} fallbacks delivered)`,
    count(rows, { channel: 'SMS', status: 'PRESUMED_DROPPED' }) === dropped && waFallbackDelivered === dropped,
    rows,
  );
  const [sms, wa] = await Promise.all([client.vendorStats('sms'), client.vendorStats('whatsapp')]);
  report.step(
    `no SMS was re-sent: the SMS vendor received exactly ${smsPrimary} messages, one per SMS candidate`,
    sms.body.accepted === smsPrimary && count(rows, { channel: 'SMS', purpose: 'FALLBACK' }) === 0,
    { accepted: sms.body.accepted, duplicateKeys: sms.body.duplicateKeys },
  );
  report.step(
    `every candidate reached on at least one channel: ${final.candidates.reached} of ${candidates} (unreached ${final.candidates.unreached}, pending ${final.candidates.pending})`,
    final.candidates.reached === candidates && final.candidates.unreached === 0,
    final.candidates,
  );
  report.step(
    'no candidate received the same notification twice on a channel (vendors saw no duplicate recipient+text)',
    sms.body.duplicateSends === 0 && wa.body.duplicateSends === 0,
    { sms: sms.body.duplicateSends, whatsapp: wa.body.duplicateSends },
  );
  report.step(
    `the SMS vendor's 100/s limit was never exceeded: at most ${sms.body.maxInAnySecond} in any second, ${sms.body.rejected429} rejected with 429`,
    sms.body.maxInAnySecond <= 100 && sms.body.rejected429 === 0,
    { maxInAnySecond: sms.body.maxInAnySecond, rejected429: sms.body.rejected429 },
  );

  // ---- extrapolation to 9 lakh (DR29: 13% SMS at 80/s, 87% WhatsApp at up to 500/s) ----
  const smsMin = 117_000 / Math.min(smsRate, 80) / 60;
  const waMin = 783_000 / Math.min(waRate, 500) / 60;
  report.step(
    `extrapolated to 9 lakh at the measured rates: SMS 1,17,000 in ${smsMin.toFixed(1)} min, WhatsApp 7,83,000 in ${waMin.toFixed(1)} min` +
      ` (WhatsApp measured ${waRate.toFixed(0)}/s here${waRate < 450 ? ': this laptop, not the vendor, is the limit; see operations.md' : ''})`,
    true,
    { smsRatePerSecond: Math.round(smsRate), whatsappRatePerSecond: Math.round(waRate), smsMinutes: +smsMin.toFixed(1), whatsappMinutes: +waMin.toFixed(1) },
  );
}
