import { waitFor, type Client } from '../client';
import type { ScenarioContext } from '../runner';
import { hubUploadRange, prepareRoster, publishKeys, waitProcess } from './scoring-common';

/** Helpers shared by the notification scenarios (13, 14). */

/** Clean notification state: no notifications, vendors and department simulator reset. */
export async function resetNotifications(client: Client) {
  const results = await Promise.all([client.notificationsReset(), client.vendorReset('sms'), client.vendorReset('whatsapp'), client.departmentSimReset()]);
  if (results.some((r) => r.status !== 200)) throw new Error(`notification reset failed: ${JSON.stringify(results.map((r) => r.status))}`);
}

/**
 * Take `applicants` candidates all the way to a published result (revision 1):
 * roster, one sheet each, FINAL keys, normalisation, schedule for a whole
 * minute ahead, build, then move the clock to that minute. Returns as soon as
 * the clock is at the minute (the moment results go live).
 */
export async function publishFresh(ctx: ScenarioContext, applicants: number) {
  const { client, report, seed } = ctx;
  await client.resultsReset();
  const roster = await prepareRoster(ctx, applicants);
  await hubUploadRange(client, 'HUB-A', 'N', seed, 0, roster.size, { unreadableRate: 0 });
  const keys = await publishKeys(client, [1, 2, 3], 'FINAL', 'final key');
  const processes = await Promise.all(Object.values(keys).map((k) => waitProcess(client, k)));
  if (!processes.every((p) => p.status === 'DONE')) throw new Error(`scoring did not finish: ${JSON.stringify(processes.map((p) => p.status))}`);
  const norm = (await client.latestNormalisation()).body;
  await waitFor('results to import the normalisation snapshot', async () => (await client.resultsNormalisation(norm.id)).body?.status === 'IMPORTED', 5 * 60_000);

  const clockNow = Date.parse((await client.call('GET', `${client.urls.results}/admin/clock`)).body.now);
  const announcedAt = new Date(Math.ceil((clockNow + 2 * 60_000) / 60_000) * 60_000).toISOString();
  const scheduled = await client.schedulePublication(norm.id, announcedAt);
  if (scheduled.status !== 202) throw new Error(`could not schedule: ${JSON.stringify(scheduled.body)}`);
  const built = await waitFor('revision 1 to be built', async () => {
    const r = (await client.currentPublication()).body?.revisions?.[0];
    return r && (r.status === 'BUILT' || r.status === 'FAILED') && r;
  }, 5 * 60_000);
  if (built.status !== 'BUILT') throw new Error(`revision 1 failed to build: ${JSON.stringify(built)}`);
  report.step(`${built.rowCount} candidates scored, normalised and ready to publish at ${announcedAt}`, true);

  await client.setClock(announcedAt);
  return { normalisationVersionId: norm.id as string, revisionId: built.id as string, candidates: built.rowCount as number, liveAt: Date.now() };
}

/** Publish revision n (the current normalisation, a stated reason) live now, and wait until it is LIVE. */
export async function publishRevisionNow(client: Client, normalisationVersionId: string, reason: string) {
  const r = await client.publishRevision(normalisationVersionId, reason);
  if (r.status !== 202) throw new Error(`revision refused: ${JSON.stringify(r.body)}`);
  await waitFor(`revision ${r.body.revisionNo} to go live`, async () => {
    const rev = (await client.currentPublication()).body?.revisions?.find((x: { revisionNo: number }) => x.revisionNo === r.body.revisionNo);
    return rev?.status === 'LIVE';
  }, 5 * 60_000);
  return r.body as { revisionId: string; revisionNo: number };
}

/** Wait until notifications has created this revision's notifications (the import job finished). */
export async function waitNotificationsImported(client: Client, revisionId: string) {
  return waitFor(`notifications to import revision ${revisionId}`, async () => {
    const list = (await client.notificationRevisions()).body as { revisionId: string; smsShare: number; candidates: number }[] | undefined;
    const n = list?.find((x) => x.revisionId === revisionId);
    return n && n.smsShare > 0 && n;
  }, 5 * 60_000);
}

export type ReportRow = { channel: 'SMS' | 'WHATSAPP'; purpose: 'PRIMARY' | 'FALLBACK'; status: string; n: number };
export const count = (rows: ReportRow[], f: Partial<ReportRow>) =>
  rows.filter((r) => (!f.channel || r.channel === f.channel) && (!f.purpose || r.purpose === f.purpose) && (!f.status || r.status === f.status)).reduce((s, r) => s + r.n, 0);
