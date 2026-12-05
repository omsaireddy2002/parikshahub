import { waitFor, type Client } from '../client';
import type { ScenarioContext } from '../runner';

/** Helpers shared by the admit card scenarios (4, 5, 6). */

export const DEFAULT_APPLICANTS = { small: 20_000, full: 900_000 };

export function applicantCount(ctx: ScenarioContext): number {
  return ctx.options.applicants ?? DEFAULT_APPLICANTS[ctx.options.scale];
}

/** Fresh seeded data, one allocation run to ACTIVE; returns the run. */
export async function seedAndAllocate(ctx: ScenarioContext, applicants: number, centres?: number) {
  const { client } = ctx;
  const seeded = await client.seedAllocationData({ seed: ctx.seed, applicants, centres, reset: true });
  if (seeded.status !== 200) throw new Error(`seed failed: ${seeded.status} ${JSON.stringify(seeded.body)}`);
  const started = await client.startAllocationRun();
  if (started.status !== 202) throw new Error(`allocation run not started: ${started.status} ${JSON.stringify(started.body)}`);
  const runId: string = started.body.runId;
  const run = await waitFor(
    'allocation run to finish',
    async () => {
      const r = await client.getAllocationRun(runId);
      return (r.body?.status === 'COMPLETED' || r.body?.status === 'FAILED') && r.body;
    },
    30 * 60_000,
  );
  if (run.status !== 'COMPLETED') throw new Error(`allocation failed: ${JSON.stringify(run.summary)}`);
  return run as { runId: string; allocatedCount: number };
}

export interface Progress {
  batchId: string;
  runId: string;
  total: number;
  generated: number;
  pending: number;
  failed: number;
  ended: number;
  ratePerSecond: number | null;
  etaSeconds: number | null;
}

/** Progress of the batch created for this allocation run (waits for it to appear). */
export async function batchProgressFor(client: Client, runId: string, timeoutMs = 10 * 60_000): Promise<Progress> {
  return waitFor(
    'admit card batch for the run',
    async () => {
      const p = await client.admitCardProgress();
      return p.status === 200 && p.body.runId === runId && (p.body as Progress);
    },
    timeoutMs,
  );
}

export async function progressNow(client: Client): Promise<Progress> {
  return (await client.admitCardProgress()).body as Progress;
}

export async function waitUntil(client: Client, what: string, test: (p: Progress) => boolean, timeoutMs: number): Promise<Progress> {
  return waitFor(what, async () => {
    const p = await progressNow(client);
    return test(p) && p;
  }, timeoutMs);
}

/** Every card in a status, page by page (internal endpoint). */
export async function allCards(client: Client, status: string) {
  const out: { cardId: string; applicantId: string; version: number; verifyUrl: string; batchId: string | null }[] = [];
  let after: string | undefined;
  for (;;) {
    const page = await client.listCards(status, after, 5000);
    if (page.status !== 200) throw new Error(`list cards failed: ${page.status}`);
    out.push(...page.body.cards);
    if (!page.body.next) break;
    after = page.body.next;
  }
  return out;
}

/** Open every QR URL through the public /verify endpoint, 50 at a time. */
export async function verifyAll(client: Client, urls: string[]) {
  const results: Record<string, number> = {};
  const invalid: unknown[] = [];
  let next = 0;
  await Promise.all(
    Array.from({ length: 50 }, async () => {
      while (next < urls.length) {
        const url = urls[next++];
        const r = await client.verifyQr(url);
        const result = r.status === 200 ? r.body.result : `HTTP_${r.status}`;
        results[result] = (results[result] ?? 0) + 1;
        if (result !== 'VALID' && invalid.length < 5) invalid.push({ url, body: r.body });
      }
    }),
  );
  return { results, invalid };
}

/** Assert every check of the internal invariants endpoint (with object storage HEADs). */
export async function reportCardInvariants(ctx: ScenarioContext, label: string) {
  const inv = await ctx.client.allocationInvariantsWithObjects();
  if (inv.status !== 200) {
    ctx.report.step(`${label}: invariants endpoint`, false, inv);
    return;
  }
  for (const c of inv.body.checks as { name: string; passed: boolean; violations: unknown[] }[]) {
    if (c.name.startsWith('I8')) ctx.report.step(`${label}: ${c.name}`, c.passed, c.violations.slice(0, 5));
  }
}
