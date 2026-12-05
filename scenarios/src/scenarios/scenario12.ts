import { waitFor } from '../client';
import { dockerAvailable, serviceContainers, startContainer, stopContainer } from '../docker';
import type { ScenarioContext } from '../runner';
import { hubUploadRange, prepareRoster, publishKeys, sheetCount, waitProcess } from './scoring-common';

/**
 * Scenario 12: "Results go live at the announced minute, for everyone at
 * once. Lookups keep working at peak even with the scoring services stopped."
 *
 *  1. Score and normalise with FINAL keys (no review sheets), so the
 *     normalisation version is publishable; results imports its snapshot.
 *  2. Schedule publication for a whole minute in the future (controllable clock).
 *  3. Before the minute: every lookup says "not published" (decided server-side).
 *  4. Move the clock to the minute: a burst of lookups all succeed, all on revision 1.
 *  5. Stop the scoring service and its workers: lookups still work.
 *  6. Invariant 10: a wrong date of birth, or someone else's roll number, reveals nothing.
 *  7. The published ranks follow the merit rules (independent check over every row).
 */
export const title = 'Results go live at the announced minute, and survive scoring being down';

export async function run(ctx: ScenarioContext): Promise<void> {
  const { client, report, seed, rng } = ctx;
  const total = sheetCount(ctx);

  await client.resultsReset();
  // Upload a sheet for EVERY candidate on the roster (including demo candidates), so all get a result.
  const roster = await prepareRoster(ctx, total);
  await hubUploadRange(client, 'HUB-A', 'R', seed, 0, roster.size, { unreadableRate: 0 });
  const keys = await publishKeys(client, [1, 2, 3], 'FINAL', 'final key');
  const processes = await Promise.all(Object.values(keys).map((k) => waitProcess(client, k)));
  report.step('every sheet scored and normalised against FINAL keys', processes.every((p) => p.status === 'DONE'), processes.map((p) => p.status));
  const norm = (await client.latestNormalisation()).body;

  await waitFor(
    'results to import the normalisation snapshot',
    async () => (await client.resultsNormalisation(norm.id)).body?.status === 'IMPORTED',
    5 * 60_000,
  );
  report.step(`results imported normalisation version ${norm.version} (${norm.overallN} candidates) from its snapshot`, true);

  // ---- schedule for a whole minute in the future ----
  const clockNow = Date.parse((await client.call('GET', `${client.urls.results}/admin/clock`)).body.now);
  const announcedAt = new Date(Math.ceil((clockNow + 2 * 60_000) / 60_000) * 60_000).toISOString();
  const scheduled = await client.schedulePublication(norm.id, announcedAt);
  report.step(`publication scheduled for ${announcedAt} (revision 1)`, scheduled.status === 202, scheduled.body);
  if (scheduled.status !== 202) return;
  const built = await waitFor('revision 1 to be built ahead of the minute', async () => {
    const p = (await client.currentPublication()).body;
    const r = p?.revisions?.[0];
    return r && (r.status === 'BUILT' || r.status === 'FAILED') && r;
  }, 5 * 60_000);
  report.step(`revision 1 built and loaded into the read model before the minute (${built.rowCount} rows)`, built.status === 'BUILT', built);

  // ---- a sample of real candidates ----
  const sample = (await client.resultsSample(500)).body.candidates as { rollNumber: string; dateOfBirth: string }[];
  const burst = async (n: number) => {
    const out = await Promise.all(sample.slice(0, n).map((c) => client.lookupResult(c.rollNumber, c.dateOfBirth)));
    return {
      published: out.filter((r) => r.status === 200 && r.body.published === true).length,
      notPublished: out.filter((r) => r.status === 200 && r.body.published === false).length,
      other: out.filter((r) => r.status !== 200).length,
      revisions: [...new Set(out.filter((r) => r.body?.revisionNo).map((r) => r.body.revisionNo))],
    };
  };

  // ---- before the minute ----
  await client.setClock(new Date(Date.parse(announcedAt) - 5_000).toISOString());
  await new Promise((r) => setTimeout(r, 1500)); // every process picks up the clock within a second
  const before = await burst(500);
  report.step(`5 s before the minute: all ${sample.length} lookups say "not published"`, before.notPublished === sample.length, before);

  // ---- at the minute ----
  await client.setClock(announcedAt);
  await new Promise((r) => setTimeout(r, 1500));
  const after = await burst(500);
  report.step(`at the minute: all ${sample.length} lookups succeed at once, all on revision 1`, after.published === sample.length && after.revisions.join() === '1', after);

  // ---- scoring down ----
  if (await dockerAvailable()) {
    const scoring = [...(await serviceContainers('scoring')), ...(await serviceContainers('scoring-worker'))];
    for (const c of scoring) await stopContainer(c.id);
    try {
      const health = await client.call('GET', `${client.urls.scoring}/health`, undefined, { timeoutMs: 3000 }).catch(() => ({ status: 0 }));
      const down = await burst(500);
      report.step(
        `with scoring and its ${scoring.length - 1} worker(s) stopped (scoring health: ${health.status || 'unreachable'}), all ${sample.length} lookups still succeed`,
        health.status !== 200 && down.published === sample.length,
        down,
      );
    } finally {
      for (const c of scoring) await startContainer(c.id).catch(() => undefined);
      await waitFor('scoring to be healthy again', async () => (await client.call('GET', `${client.urls.scoring}/health`, undefined, { timeoutMs: 3000 })).status === 200, 3 * 60_000).catch(() => undefined);
    }
  } else {
    report.step('Docker API reachable to stop scoring (mount /var/run/docker.sock)', false);
  }

  // ---- invariant 10: nothing about anyone else ----
  const [me, other] = rng.sample(sample, 2);
  const wrongDob = await client.lookupResult(me.rollNumber, me.dateOfBirth === '1990-01-01' ? '1990-01-02' : '1990-01-01');
  const othersRoll = await client.lookupResult(other.rollNumber, me.dateOfBirth === other.dateOfBirth ? '1900-01-01' : me.dateOfBirth);
  const unknown = await client.lookupResult('R999999999', me.dateOfBirth);
  const same = (r: { status: number; body: unknown }) => r.status === 404 && JSON.stringify(r.body) === JSON.stringify(unknown.body);
  report.step(
    'I10 a wrong date of birth, or another candidate\'s roll number, gets exactly the same answer as an unknown roll number (nothing revealed)',
    unknown.status === 404 && same(wrongDob) && same(othersRoll),
    { wrongDob: wrongDob.body, othersRoll: othersRoll.body, unknown: unknown.body },
  );
  // Guessing a date of birth is rate limited: after 10 wrong tries the roll number is locked for 15 minutes.
  const guesses = [];
  for (let i = 0; i < 11; i++) guesses.push((await client.lookupResultPublic(other.rollNumber, `1900-01-${String(i + 1).padStart(2, '0')}`)).status);
  report.step(
    `guessing a date of birth is stopped: 10 wrong tries answer 404, the 11th 429 (${guesses.join(',')})`,
    guesses.slice(0, 10).every((s) => s === 404) && guesses[10] === 429,
    guesses,
  );
  const mine = await client.lookupResult(me.rollNumber, me.dateOfBirth);
  report.step('a correct lookup returns only that candidate\'s own result', mine.body?.rollNumber === me.rollNumber && !('applicantId' in (mine.body ?? {})), mine.body);

  // ---- merit order, checked independently over every published row ----
  const rows = await client.allRevisionRows(built.id);
  let bad = 0;
  for (let i = 1; i < rows.length; i++) {
    const a = rows[i - 1];
    const b = rows[i];
    const ok =
      a.normalisedHundredths > b.normalisedHundredths ||
      (a.normalisedHundredths === b.normalisedHundredths &&
        (a.wrong < b.wrong ||
          (a.wrong === b.wrong && (a.dateOfBirth < b.dateOfBirth || (a.dateOfBirth === b.dateOfBirth && a.rollNumber < b.rollNumber)))));
    if (!ok || b.rank !== i + 1) bad++;
  }
  report.step(`all ${rows.length} ranks follow merit order: marks, fewer wrong, earlier DOB, roll number`, bad === 0 && rows.length === built.rowCount, { bad });

  await client.resetClock();
}
