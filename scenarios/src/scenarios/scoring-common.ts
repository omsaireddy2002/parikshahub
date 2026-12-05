import { waitFor, type Client } from '../client';
import type { ScenarioContext } from '../runner';
import { seedAndAllocate } from './cards-common';

/** Helpers shared by the scoring scenarios (7, 10, 11). */

export const DEFAULT_SHEETS = { small: 20_000, full: 200_000 };

export function sheetCount(ctx: ScenarioContext): number {
  return ctx.options.applicants ?? DEFAULT_SHEETS[ctx.options.scale];
}

/**
 * Fresh scoring state (dev reset), fresh seeded applicants allocated to seats,
 * and wait until scoring has received the whole roster through SeatsAssigned.
 */
export async function prepareRoster(ctx: ScenarioContext, applicants: number) {
  const { client } = ctx;
  const reset = await client.scoringReset();
  if (reset.status !== 200) throw new Error(`scoring reset failed: ${reset.status}`);
  const run = await seedAndAllocate(ctx, applicants);
  const roster = await waitFor(
    'scoring to receive the roster (SeatsAssigned events)',
    async () => {
      const r = await client.rosterPage();
      return r.status === 200 && r.body.runId === run.runId && r.body;
    },
    10 * 60_000,
  );
  return { runId: run.runId, size: roster.size as number };
}

/** Upload sheets for roster[offset, offset + limit) in hub batches of at most 10,000. */
export async function hubUploadRange(client: Client, hubId: string, prefix: string, seed: number, offset: number, limit: number, extra: Record<string, unknown> = {}) {
  const results = [];
  for (let start = 0, n = 0; start < limit; start += 10_000, n++) {
    const batchId = `${prefix}-${n}`;
    const def = await client.hubDefineBatch({ hubId, batchId, seed, offset: offset + start, limit: Math.min(10_000, limit - start), ...extra });
    if (def.status !== 201) throw new Error(`hub batch failed: ${JSON.stringify(def.body)}`);
    const up = await client.hubUpload(hubId, batchId);
    results.push({ batchId, ...up.body });
  }
  return results;
}

/** Publish each shift's key; `edit` may change the true key first. Returns shift -> keyVersionId. */
export async function publishKeys(
  client: Client,
  shifts: number[],
  status: 'PROVISIONAL' | 'FINAL',
  reason: string,
  edit: (shift: number, key: KeyEntry[]) => KeyEntry[] = (_s, k) => k,
): Promise<Record<number, string>> {
  const out: Record<number, string> = {};
  for (const shift of shifts) {
    const truth = (await client.hubAnswerKey(shift)).body as KeyEntry[];
    const r = await client.publishKey({ shift, status, reason, answers: edit(shift, truth) });
    if (r.status !== 201) throw new Error(`publish key failed: ${JSON.stringify(r.body)}`);
    out[shift] = r.body.keyVersionId;
  }
  return out;
}

export type KeyEntry = { q: number; accepted: string[] } | { q: number; dropped: true };

export async function waitProcess(client: Client, keyVersionId: string, timeoutMs = 30 * 60_000) {
  return waitFor(
    `re-scoring process for key ${keyVersionId} to finish`,
    async () => {
      const r = await client.processByKey(keyVersionId);
      return r.status === 200 && ['DONE', 'FAILED', 'SUPERSEDED'].includes(r.body.status) && r.body;
    },
    timeoutMs,
  );
}

// ---------------------------------------------------------------------------
// An INDEPENDENT implementation of the scoring rules and normalisation, written
// separately from the service's code, to check the service's stored results.
// ---------------------------------------------------------------------------

export function questionQuarters(entry: KeyEntry, marked: string): number {
  if ('dropped' in entry) return 4;
  if (marked === 'BLANK' || marked === '-') return 0;
  return entry.accepted.includes(marked) ? 4 : -1;
}

export function recomputeNormalisation(marks: { applicantId: string; shift: number; rawQuarters: number }[]) {
  const stats = (xs: number[]) => {
    const mean = xs.reduce((a, b) => a + b, 0) / xs.length;
    return { mean, sd: Math.sqrt(xs.reduce((a, b) => a + (b - mean) ** 2, 0) / xs.length) };
  };
  // Same summation order as documented: by shift, then applicant id.
  const sorted = [...marks].sort((a, b) => a.shift - b.shift || (a.applicantId < b.applicantId ? -1 : a.applicantId > b.applicantId ? 1 : 0));
  const overall = stats(sorted.map((m) => m.rawQuarters / 4));
  const byShift = new Map<number, { mean: number; sd: number }>();
  for (const s of [...new Set(sorted.map((m) => m.shift))]) byShift.set(s, stats(sorted.filter((m) => m.shift === s).map((m) => m.rawQuarters / 4)));
  // Half away from zero at the very end only; "|| 0" avoids a negative zero.
  const round = (x: number) => (x < 0 ? -1 : 1) * Math.floor(Math.abs(x) * 100 + 0.5 + 1e-9) || 0;
  return new Map(
    sorted.map((m) => {
      const s = byShift.get(m.shift)!;
      const v = s.sd === 0 ? overall.mean : ((m.rawQuarters / 4 - s.mean) / s.sd) * overall.sd + overall.mean;
      return [m.applicantId, round(v)];
    }),
  );
}

/** The revised key used by Scenarios 10 and 11: 3 changed answers and 1 dropped question. */
export const REVISED = { twoAnswers: 10, changed: [20, 30], dropped: 40 };
export function reviseKey(key: KeyEntry[]): KeyEntry[] {
  const other = (a: string) => ['A', 'B', 'C', 'D'].find((o) => o !== a)!;
  return key.map((e) => {
    if ('dropped' in e) return e;
    if (e.q === REVISED.twoAnswers) return { q: e.q, accepted: [...e.accepted, other(e.accepted[0])].sort() }; // two correct answers
    if (REVISED.changed.includes(e.q)) return { q: e.q, accepted: [other(e.accepted[0])] }; // answer changed
    if (e.q === REVISED.dropped) return { q: e.q, dropped: true as const };
    return e;
  });
}
