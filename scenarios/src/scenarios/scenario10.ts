import type { ScenarioContext } from '../runner';
import { killContainer, serviceContainers, startContainer } from '../docker';
import { waitFor } from '../client';
import {
  REVISED,
  hubUploadRange,
  prepareRoster,
  publishKeys,
  questionQuarters,
  recomputeNormalisation,
  reviseKey,
  sheetCount,
  waitProcess,
  type KeyEntry,
} from './scoring-common';

/**
 * Scenario 10: "The revised key changes 3 answers and drops 1 question. Every
 * affected sheet is re-scored, normalisation is recomputed, and each candidate
 * can see why their marks changed."
 *
 * Also the body of Scenario 11 (scenario11.ts): the same flow with a scoring
 * worker container killed in the middle of re-scoring.
 */
export const title = 'Revised key: re-score, re-normalise, explain every change';

export async function run(ctx: ScenarioContext, opts: { killWorker?: boolean } = {}): Promise<void> {
  const { client, report, seed, rng } = ctx;
  const total = sheetCount(ctx);
  await prepareRoster(ctx, total);
  const uploads = await hubUploadRange(client, 'HUB-A', 'S', seed, 0, total, { unreadableRate: 0.005 });
  const rate = uploads.map((u) => u.sheetsPerSecond);
  report.step(`${total} sheets uploaded (${rate.join(', ')} sheets/s per batch)`, uploads.every((u) => (u.results?.stored ?? 0) > 0), uploads);

  // ---- provisional keys: score everything, normalise ----
  const t0 = Date.now();
  const provisional = await publishKeys(client, [1, 2, 3], 'PROVISIONAL', 'provisional key');
  const first = await Promise.all(Object.values(provisional).map((k) => waitProcess(client, k)));
  report.step(
    `provisional keys: all sheets scored and normalised in ${((Date.now() - t0) / 1000).toFixed(1)} s`,
    first.every((p) => p.status === 'DONE'),
    first.map((p) => ({ shift: p.shift, status: p.status, failure: p.failureReason })),
  );
  const normBefore = (await client.latestNormalisation()).body;
  report.step(`the three provisional keys produced exactly one normalisation version (${normBefore.version})`, normBefore.version === 1, normBefore);

  // ---- revised key for shift 1: 3 changed answers (one now has two correct answers), 1 dropped ----
  if (opts.killWorker) await client.scoringFaults(2500); // hold each chunk open 2.5 s so the kill lands mid-chunk
  const t1 = Date.now();
  const revised = await publishKeys(client, [1], 'PROVISIONAL', 'revised after objections: Q10 two answers, Q20 and Q30 changed, Q40 dropped', (_s, k) => reviseKey(k));

  let done: any;
  if (opts.killWorker) {
    const workers = await serviceContainers('scoring-worker');
    report.step(`at least 2 scoring workers running (${workers.length})`, workers.length >= 2, workers);
    // Kill about halfway: once at least 40% of the shift is re-scored (not all of it).
    const samples: string[] = [];
    let mid: any = null;
    const deadline = Date.now() + 5 * 60_000;
    while (!mid && Date.now() < deadline) {
      const p = (await client.processByKey(revised[1])).body;
      if (p?.progress) samples.push(`${p.status} ${p.progress.scored}/${p.progress.expected}`);
      if (p?.progress && p.progress.scored >= p.progress.expected * 0.4 && p.progress.scored < p.progress.expected) mid = p;
      else if (p?.status && p.status !== 'RESCORING') break; // finished before we could kill: report it
      else await new Promise((r) => setTimeout(r, 100));
    }
    if (workers.length >= 1) {
      await killContainer(workers[0].id);
      report.step(
        `killed ${workers[0].name} (SIGKILL) mid-re-score at ${mid ? `${mid.progress.scored}/${mid.progress.expected}` : 'unknown progress'}`,
        mid !== null,
        { progressSamples: [...new Set(samples)].slice(-10) },
      );
    }
    try {
      await client.scoringFaults(0); // let the survivors finish at full speed
      done = await waitProcess(client, revised[1]);
    } finally {
      await startContainer(workers[0].id).catch(() => undefined);
    }
  } else {
    done = await waitProcess(client, revised[1]);
  }
  report.step(
    `revised key: process ${done.status} in ${((Date.now() - t1) / 1000).toFixed(1)} s (RESCORING -> NORMALISING -> DONE)`,
    done.status === 'DONE',
    { status: done.status, failedStep: done.failedStep, failure: done.failureReason },
  );
  report.step(
    `every sheet of shift 1 re-scored against the revised key (${done.progress.scored}/${done.progress.expected})`,
    done.progress.scored === done.progress.expected && done.progress.expected > 0,
    done.progress,
  );

  // ---- normalisation recomputed with the new key version ----
  const normAfter = (await client.latestNormalisation()).body;
  report.step(
    `normalisation recomputed: version ${normBefore.version} -> ${normAfter.version}, using the revised key for shift 1 and the old keys for 2 and 3`,
    normAfter.version === normBefore.version + 1 && // exactly one new version, no duplicates
      normAfter.keyVersionIds['1'] === revised[1] &&
      normAfter.keyVersionIds['2'] === provisional[2] &&
      normAfter.keyVersionIds['3'] === provisional[3],
    { before: normBefore.keyVersionIds, after: normAfter.keyVersionIds },
  );

  // ---- independent recomputation from raw marks ----
  const stored = (await client.normalisationMarks(normAfter.id)).body.marks as { applicantId: string; shift: number; rawQuarters: number; normalisedHundredths: number }[];
  const mine = recomputeNormalisation(stored);
  const mismatches = stored.filter((m) => mine.get(m.applicantId) !== m.normalisedHundredths);
  report.step(
    `an independent recomputation of all ${stored.length} normalised marks from raw marks matches exactly`,
    mismatches.length === 0 && stored.length > 0,
    mismatches.slice(0, 5).map((m) => ({ ...m, recomputed: mine.get(m.applicantId) })),
  );

  // ---- "why did my marks change?" for sample candidates, checked by hand ----
  const before = new Map(((await client.normalisationMarks(normBefore.id)).body.marks as typeof stored).map((m) => [m.applicantId, m]));
  const shift1 = stored.filter((m) => m.shift === 1);
  const sample = rng.sample(shift1, Math.min(25, shift1.length));
  const changed = [REVISED.twoAnswers, ...REVISED.changed, REVISED.dropped].sort((a, b) => a - b);
  const problems: unknown[] = [];
  for (const m of sample) {
    const v = (await client.marksChanges(m.applicantId)).body;
    const qs = v.questionsChanged as { question: number; oldAccepted: string[] | 'DROPPED'; newAccepted: string[] | 'DROPPED'; candidateMarked: string; oldMarks: number; newMarks: number; change: number }[];
    let sum = 0;
    for (const q of qs) {
      const toEntry = (a: string[] | 'DROPPED'): KeyEntry => (a === 'DROPPED' ? { q: q.question, dropped: true } : { q: q.question, accepted: a });
      const oldQ = questionQuarters(toEntry(q.oldAccepted), q.candidateMarked) / 4;
      const newQ = questionQuarters(toEntry(q.newAccepted), q.candidateMarked) / 4;
      if (oldQ !== q.oldMarks || newQ !== q.newMarks || newQ - oldQ !== q.change) problems.push({ applicant: m.applicantId, q, oldQ, newQ });
      sum += newQ - oldQ;
    }
    const prev = before.get(m.applicantId)!;
    const ok =
      JSON.stringify(qs.map((q) => q.question)) === JSON.stringify(changed) &&
      v.raw.old === prev.rawQuarters / 4 &&
      v.raw.new === m.rawQuarters / 4 &&
      v.raw.new - v.raw.old === sum &&
      v.keyVersions.old.keyVersionId === provisional[1] &&
      v.keyVersions.new.keyVersionId === revised[1] &&
      v.normalised.old?.mark === prev.normalisedHundredths / 100 &&
      v.normalised.new?.mark === m.normalisedHundredths / 100 &&
      v.normalised.new?.normalisationVersionId === normAfter.id;
    if (!ok) problems.push({ applicant: m.applicantId, view: v });
  }
  report.step(
    `"why did my marks change?" matches a hand computation for ${sample.length} sample candidates (4 questions each, raw and normalised, with version ids)`,
    problems.length === 0,
    problems.slice(0, 3),
  );
}
