import type { ScenarioContext } from '../runner';
import { prepareRoster, publishKeys, sheetCount, waitProcess } from './scoring-common';

/**
 * Scenario 7: "A hub's upload breaks halfway, then resumes. Another hub
 * uploads the same batch twice."
 *
 *  - hub A uploads the first half of the sheets; its upload breaks at 40%
 *    and resumes by asking which sheets are missing;
 *  - hub B uploads the second half twice AT THE SAME TIME, then once more;
 *  - hub C sends 3 of hub B's barcodes with different content (they must be
 *    flagged for review, never replace the stored sheets);
 *  - 2 corrupt images and ~1% unreadable sheets are part of the load.
 * Then keys are published and everything readable is scored.
 * Invariant 4: every manifest sheet stored exactly once, every readable sheet
 * scored exactly once against the current key, nothing lost.
 */
export const title = 'Scanning: broken upload resumes, duplicate and concurrent batch uploads';

export async function run(ctx: ScenarioContext): Promise<void> {
  const { client, report, seed } = ctx;
  const total = sheetCount(ctx);
  const roster = await prepareRoster(ctx, total);
  report.step(`roster of ${roster.size} candidates reached scoring through SeatsAssigned events`, roster.size >= total);
  const half = Math.floor(total / 2);

  // ---- hub A: break at 40%, then resume ----
  const a = await client.hubDefineBatch({ hubId: 'HUB-A', batchId: 'A-1', seed, offset: 0, limit: half, corrupt: 2, unreadableRate: 0.01 });
  const broken = await client.hubUpload('HUB-A', 'A-1', { stopAfter: Math.floor(half * 0.4) });
  const midway = await client.scanBatchStatus('HUB-A', 'A-1');
  report.step(
    `hub A's upload breaks after ${broken.body.attempted} of ${a.body.sheets} sheets; status lists the ${midway.body.missing.length} still missing`,
    broken.body.stoppedEarly === true && midway.body.missing.length === a.body.sheets - broken.body.attempted,
    { broken: broken.body, midway: { received: midway.body.received, missing: midway.body.missing.length } },
  );
  const t0 = Date.now();
  const resumed = await client.hubUpload('HUB-A', 'A-1');
  const after = await client.scanBatchStatus('HUB-A', 'A-1');
  report.step(
    `hub A resumes and uploads only the missing ${resumed.body.attempted} (${resumed.body.sheetsPerSecond}/s); nothing missing now`,
    resumed.body.attempted === midway.body.missing.length && after.body.missing.length === 0 && (resumed.body.results.stored ?? 0) === resumed.body.attempted,
    resumed.body,
  );

  // ---- hub B: the same batch twice at once, then again ----
  await client.hubDefineBatch({ hubId: 'HUB-B', batchId: 'B-1', seed, offset: half, limit: total - half, unreadableRate: 0.01 });
  const [b1, b2] = await Promise.all([client.hubUpload('HUB-B', 'B-1'), client.hubUpload('HUB-B', 'B-1')]);
  const stored = (b1.body.results.stored ?? 0) + (b2.body.results.stored ?? 0);
  report.step(
    `hub B uploads the same batch twice concurrently: ${stored} stored, ${(b1.body.results.duplicate ?? 0) + (b2.body.results.duplicate ?? 0)} recognised as duplicates`,
    stored === total - half,
    { first: b1.body.results, second: b2.body.results },
  );
  const b3 = await client.hubUpload('HUB-B', 'B-1');
  report.step('hub B uploads the batch a third time: nothing missing, nothing stored again', b3.body.attempted === 0, b3.body);

  // ---- hub C: same barcodes as 3 of hub B's sheets, different content ----
  await client.hubDefineBatch({ hubId: 'HUB-C', batchId: 'C-1', seed, offset: half, limit: 3, alterAll: true });
  const c = await client.hubUpload('HUB-C', 'C-1');
  const cStatus = await client.scanBatchStatus('HUB-C', 'C-1');
  report.step(
    'hub C sends 3 known barcodes with different content: flagged as conflicts, stored sheets untouched',
    (c.body.results.conflict_flagged_for_review ?? 0) === 3 && cStatus.body.conflicts.length === 3,
    { upload: c.body.results, status: cStatus.body },
  );
  const uploadSeconds = (Date.now() - t0) / 1000;

  // ---- score: publish provisional keys, wait for the processes ----
  const keys = await publishKeys(client, [1, 2, 3], 'PROVISIONAL', 'provisional key');
  const processes = await Promise.all(Object.values(keys).map((k) => waitProcess(client, k)));
  report.step(
    'publishing the keys scores every readable sheet (processes DONE)',
    processes.every((p) => p.status === 'DONE'),
    processes.map((p) => ({ shift: p.shift, status: p.status, failure: p.failureReason })),
  );

  const summary = (await client.scanSummary()).body;
  const sheets = summary.sheets as Record<string, number>;
  report.step(
    `every manifest sheet stored exactly once: ${summary.totalSheets} sheets for ${total} barcodes`,
    summary.totalSheets === total,
    summary,
  );
  report.step(`the 2 corrupt images are parked as CORRUPT (${sheets.CORRUPT ?? 0}), not lost and not scored`, (sheets.CORRUPT ?? 0) === 2, sheets);
  report.step(`unreadable sheets wait in REVIEW (${sheets.REVIEW ?? 0}), never scored automatically`, (sheets.REVIEW ?? 0) > 0, sheets);
  report.step(`3 conflicts flagged for a person (${summary.conflicts})`, summary.conflicts === 3, summary);
  const latest = (summary.scoresPerKey as { key_version_id: string; scores: number }[]).filter((k) => Object.values(keys).includes(k.key_version_id));
  const scored = latest.reduce((n, k) => n + k.scores, 0);
  report.step(
    `every readable sheet scored exactly once against the current key: ${scored} scores for ${sheets.SCORABLE ?? 0} scorable sheets`,
    scored === (sheets.SCORABLE ?? 0) && (sheets.RECEIVED ?? 0) === 0,
    summary,
  );
  report.step(`upload of ${total} sheets across hubs took ${uploadSeconds.toFixed(0)} s after the break`, true);

  const inv = await client.scoringInvariants(true);
  for (const c of inv.body.checks as { name: string; passed: boolean; violations: unknown[] }[]) {
    if (c.name.startsWith('I4')) report.step(`after the uploads: ${c.name}`, c.passed, c.violations.slice(0, 5));
  }
}
