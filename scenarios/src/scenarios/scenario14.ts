import { waitFor } from '../client';
import type { ScenarioContext } from '../runner';
import { publishFresh, publishRevisionNow, resetNotifications } from './notify-common';

/**
 * Scenario 14 (department part): every recruiting department receives every
 * result revision, signed, exactly once and in order, even one that was down
 * for a whole day.
 *
 *  1. Publish revision 1: all 40 departments receive it.
 *  2. DEPT-07's system goes down for a day (shared clock).
 *  3. Revisions 2 and 3 are published: the other 39 receive them; DEPT-07's
 *     deliveries keep failing and back off (attempts grow, never above 1 h apart).
 *  4. The clock moves through the day; DEPT-07 comes back and receives
 *     revision 2 then 3, once each, signatures valid.
 */
export const title = 'Departments receive every revision, signed, once and in order, even after a day of downtime';

const DOWN = 'DEPT-07';
const HOUR = 60 * 60_000;

type Received = { departments: Record<string, { revisionNo: number }[]>; rejected: number; ignored: number; downErrors: number };

export async function run(ctx: ScenarioContext): Promise<void> {
  const { client, report } = ctx;
  await resetNotifications(client);
  const received = async () => (await client.departmentsReceived()).body as Received;
  const revisionsOf = (r: Received, code: string) => (r.departments[code] ?? []).map((x) => x.revisionNo);

  const pub = await publishFresh(ctx, ctx.options.applicants ?? 2000);
  const r1 = await waitFor('all 40 departments to receive revision 1', async () => {
    const r = await received();
    return Object.values(r.departments).every((l) => l.length === 1) && r;
  }, 5 * 60_000);
  report.step('revision 1: all 40 departments received a signed notification', Object.keys(r1.departments).length === 40 && r1.rejected === 0, { rejected: r1.rejected });

  // ---- DEPT-07 down for a day; two more revisions ----
  await client.departmentDown(DOWN, 24 * HOUR);
  await publishRevisionNow(client, pub.normalisationVersionId, 'answer key correction (scenario 14)');
  await publishRevisionNow(client, pub.normalisationVersionId, 'second correction (scenario 14)');
  const others = await waitFor('the other 39 departments to receive revisions 2 and 3', async () => {
    const r = await received();
    return Object.entries(r.departments).filter(([c]) => c !== DOWN).every(([, l]) => l.length === 3) && r;
  }, 5 * 60_000);
  report.step(`revisions 2 and 3 reached the other 39 departments while ${DOWN} is down`, revisionsOf(others, DOWN).join() === '1', { [DOWN]: revisionsOf(others, DOWN) });

  // ---- through the day, two hours at a time (22 h: still inside the day) ----
  for (let h = 0; h < 22; h += 2) {
    await client.advanceClock(2 * HOUR);
    await new Promise((r) => setTimeout(r, 2500));
  }
  const during = (await client.departmentDeliveries(DOWN)).body as { revisionNo: number; status: string; attempts: number; lastError: string | null }[];
  const stillDown = await received();
  report.step(
    `through the simulated day ${DOWN} kept failing (${stillDown.downErrors} errors); revision 2 retried with back-off (${during[1]?.attempts} attempts), revision 3 waits behind it`,
    revisionsOf(stillDown, DOWN).join() === '1' && (during[1]?.attempts ?? 0) >= 3 && during[2]?.attempts === 0,
    during.map((d) => ({ revisionNo: d.revisionNo, status: d.status, attempts: d.attempts, lastError: d.lastError })),
  );

  // ---- the day is over ----
  await client.advanceClock(4 * HOUR);
  const back = await waitFor(`${DOWN} to catch up`, async () => {
    const r = await received();
    return revisionsOf(r, DOWN).length >= 3 && r;
  }, 3 * 60_000).catch(() => received());
  report.step(
    `${DOWN} back after a day: received revisions ${revisionsOf(back, DOWN).join(', ')} (every revision exactly once, in order)`,
    revisionsOf(back, DOWN).join() === '1,2,3',
    revisionsOf(back, DOWN),
  );
  const all = Object.entries(back.departments).filter(([, l]) => l.map((x) => x.revisionNo).join() === '1,2,3').length;
  report.step(
    `all 40 departments hold revisions 1, 2, 3 once each; every signature was valid (${back.rejected} rejected), nothing re-delivered (${back.ignored} ignored)`,
    all === 40 && back.rejected === 0 && back.ignored === 0,
    { complete: all, rejected: back.rejected, ignored: back.ignored },
  );
}
