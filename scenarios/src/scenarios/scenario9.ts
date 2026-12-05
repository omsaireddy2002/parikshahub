import { waitFor } from '../client';
import { dockerAvailable, killContainer, serviceContainers, startContainer } from '../docker';
import type { ScenarioContext } from '../runner';
import { prepareRoster } from './scoring-common';

/**
 * Scenario 9: "12,000 objections are filed and paid for. Upheld ones are
 * refunded exactly once."
 *
 *  1. Provisional keys for the three shifts, objections open for 2 days (shared clock).
 *  2. 4,000 candidates each object to 3 of their own shift's 10 disputed
 *     questions: 12,000 objections, ₹100 each, paid through the gateway. Every
 *     success callback is sent twice, and for 1 in 10 payments the second copy
 *     is held back and delivered late (after the decisions).
 *  3. The window closes (clock moved); the subject expert upholds 4 and rejects
 *     6 questions per shift.
 *  4. Refunds start; the payments worker is killed while refunding, then restarted.
 *  5. Invariant 1: every paid objection on an upheld question refunded exactly
 *     once, no rejected one refunded, nobody charged twice: from payments' own
 *     records AND from the gateway simulator's ledger.
 * Scaled with --applicants N: N objections (N/3 candidates), same proportions.
 */
export const title = 'Objections paid per question; upheld ones refunded exactly once, with duplicate callbacks and a worker killed mid-refund';

const DAY = 24 * 60 * 60_000;

async function inBatches<T, R>(items: T[], size: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < items.length; i += size) out.push(...(await Promise.all(items.slice(i, i + size).map(fn))));
  return out;
}

export async function run(ctx: ScenarioContext): Promise<void> {
  const { client, report, rng } = ctx;
  const objections = ctx.options.applicants ?? 12_000;
  const candidates = Math.ceil(objections / 3);

  // ---- roster and provisional keys ----
  const roster = await prepareRoster(ctx, candidates);
  const entries: { applicantId: string; shift: number }[] = [];
  let after: string | undefined;
  do {
    const page = await client.rosterPage(after);
    entries.push(...page.body.entries);
    after = page.body.next ?? undefined;
  } while (after);
  const clockNow = Date.parse((await client.call('GET', `${client.urls.scoring}/admin/clock`)).body.now);
  const closesAt = new Date(clockNow + 2 * DAY).toISOString();
  const keys: Record<number, string> = {};
  for (const shift of [1, 2, 3]) {
    const truth = (await client.hubAnswerKey(shift)).body as { q: number; accepted: string[] }[];
    const r = await client.publishKey({ shift, status: 'PROVISIONAL', reason: 'provisional key', answers: truth, objectionsCloseAt: closesAt });
    if (r.status !== 201) throw new Error(`publish key failed: ${JSON.stringify(r.body)}`);
    keys[shift] = r.body.keyVersionId;
  }
  // Per shift: 10 disputed questions; the first 4 will be upheld, the other 6 rejected.
  const disputed: Record<number, number[]> = {};
  for (const shift of [1, 2, 3]) disputed[shift] = rng.sample(Array.from({ length: 150 }, (_, i) => i + 1), 10);
  const upheld = (shift: number, q: number) => disputed[shift].indexOf(q) < 4;
  report.step(`${roster.size} candidates on the roster; provisional keys published for 3 shifts, objections open until ${closesAt}`, Object.keys(keys).length === 3);

  // ---- file ----
  const chosen = entries.slice(0, candidates).map((e) => ({ ...e, questions: rng.sample(disputed[e.shift], 3) }));
  const filed = await inBatches(chosen, 50, (c) => client.fileObjections(c.applicantId, c.questions));
  const filedCount = filed.reduce((n, r) => n + (r.body?.filed?.length ?? 0), 0);
  report.step(`${chosen.length} candidates filed ${filedCount} objections on their own shift's paper`, filed.every((r) => r.status === 201) && filedCount === chosen.length * 3, filed.find((r) => r.status !== 201)?.body);
  const refile = await client.fileObjections(chosen[0].applicantId, chosen[0].questions);
  report.step('filing the same objections again creates nothing new', refile.body?.filed?.length === 0, refile.body);

  // ---- pay: ₹100 each; every success callback twice, 1 in 10 with the second copy held back (late) ----
  const payments = chosen.flatMap((c) => c.questions.map((q) => ({ applicantId: c.applicantId, reference: `${keys[c.shift]}:${q}`, shift: c.shift, q })));
  const late = new Set(payments.filter((_, i) => i % 10 === 0).map((p) => `${p.applicantId}/${p.reference}`));
  const t0 = Date.now();
  await client.setGatewayFaults({ callbackCount: 2 });
  const opened = await inBatches(payments, 40, async (p) => {
    // The fee is created by payments from ObjectionFiled: retry until it exists.
    for (let i = 0; i < 50; i++) {
      const r = await client.payObjection(p.applicantId, p.reference);
      if (r.status === 200) return r;
      await new Promise((res) => setTimeout(res, 200));
    }
    return { status: 0, body: null, timedOut: false };
  });
  const lateOrders = opened.filter((r, i) => r.status === 200 && late.has(`${payments[i].applicantId}/${payments[i].reference}`)).map((r) => r.body.gatewayOrderId as string);
  const onTime = opened.filter((r, i) => r.status === 200 && !late.has(`${payments[i].applicantId}/${payments[i].reference}`)).map((r) => r.body.gatewayOrderId as string);
  await inBatches(onTime, 40, (g) => client.capture(g));
  await client.setGatewayFaults({ callbackCount: 2, delayOneCallback: true });
  await inBatches(lateOrders, 40, (g) => client.capture(g));
  await client.setGatewayFaults({});
  const allPaid = await waitFor('every objection to be paid (scoring has been told)', async () => {
    const sums = await Promise.all(Object.values(keys).map((k) => client.objectionSummary(k)));
    const paid = sums.flatMap((s) => s.body as { paid: number }[]).reduce((n, r) => n + r.paid, 0);
    return paid === payments.length && paid;
  }, 15 * 60_000).catch(() => 0);
  report.step(
    `${payments.length} objections paid in ${((Date.now() - t0) / 1000).toFixed(0)} s; every success callback sent twice, ${lateOrders.length} second copies held back to arrive late`,
    allPaid === payments.length && opened.every((r) => r.status === 200),
  );

  // ---- decide ----
  await client.advanceClock(2 * DAY + 60_000);
  await new Promise((r) => setTimeout(r, 1500)); // every service picks up the clock within a second
  let decisions = 0;
  for (const shift of [1, 2, 3]) {
    for (const q of disputed[shift]) {
      const body = upheld(shift, q)
        ? { question: q, decision: 'UPHELD', reason: 'a second option is also correct (scenario 9)', accepted: ['A', 'B'] }
        : { question: q, decision: 'REJECTED', reason: 'the key is correct (scenario 9)' };
      const r = await client.decideQuestion(keys[shift], body);
      if (r.status === 200) decisions++;
    }
  }
  const expectedRefunds = payments.filter((p) => upheld(p.shift, p.q)).length;
  report.step(`the window closed; 12 questions upheld and 18 rejected (${expectedRefunds} paid objections to refund)`, decisions === 30);

  // ---- refunds, with the payments worker killed mid-way; then the late callbacks ----
  if (await dockerAvailable()) {
    await waitFor('refunds to be under way', async () => {
      const m = ((await client.financeObjections()).body as { reference: string; refunded: number }[]).filter((r) => Object.values(keys).some((k) => r.reference.startsWith(`${k}:`)));
      return m.reduce((n, r) => n + r.refunded, 0) > 0;
    }, 5 * 60_000).catch(() => undefined);
    const workers = await serviceContainers('payments-worker');
    const before = ((await client.financeObjections()).body as { reference: string; refunded: number }[])
      .filter((r) => Object.values(keys).some((k) => r.reference.startsWith(`${k}:`)))
      .reduce((n, r) => n + r.refunded, 0);
    for (const w of workers) await killContainer(w.id);
    report.step(`payments worker killed while refunding (${before} of ${expectedRefunds} refunded at that moment)`, before < expectedRefunds, { before });
    await new Promise((r) => setTimeout(r, 3000));
    for (const w of workers) await startContainer(w.id);
  } else {
    report.step('Docker API reachable to kill the payments worker (mount /var/run/docker.sock)', false);
  }
  await client.call('POST', `${client.urls.gateway}/admin/release-delayed`);
  const money = await waitFor('every upheld objection refunded', async () => {
    const all = (await client.financeObjections()).body as { reference: string; decision: string | null; paid: number; upheld_refunds: number; refunded: number; refunds_pending: number }[];
    const m = all.filter((r) => Object.values(keys).some((k) => r.reference.startsWith(`${k}:`)));
    return m.reduce((n, r) => n + r.refunded, 0) >= expectedRefunds && m.every((r) => r.refunds_pending === 0) && all;
  }, 10 * 60_000).catch(async () => (await client.financeObjections()).body);

  // Only this run's key versions (payments keeps objection money from earlier runs too).
  const mine = (money as any[]).filter((r) => Object.values(keys).some((k) => r.reference.startsWith(`${k}:`)));
  const up = mine.filter((r: any) => r.decision === 'UPHELD');
  const rej = mine.filter((r: any) => r.decision === 'REJECTED');
  report.step(
    `every paid objection on an upheld question refunded exactly once: ${up.reduce((n: number, r: any) => n + r.refunded, 0)} refunds for ${up.reduce((n: number, r: any) => n + r.paid, 0)} paid`,
    up.every((r: any) => r.paid === r.upheld_refunds && r.refunded === r.paid) && up.reduce((n: number, r: any) => n + r.paid, 0) === expectedRefunds,
    up.filter((r: any) => !(r.paid === r.upheld_refunds && r.refunded === r.paid)).slice(0, 5),
  );
  report.step(
    `no objection on a rejected question refunded (${rej.reduce((n: number, r: any) => n + r.paid, 0)} paid, ${rej.reduce((n: number, r: any) => n + r.upheld_refunds, 0)} refunds)`,
    rej.every((r: any) => r.upheld_refunds === 0),
  );

  // ---- the gateway's own ledger ----
  const ledger = (await client.gatewayLedger()).body.customers as { customerRef: string; captures: unknown[]; refunds: { gatewayTxnId: string }[] }[];
  const objectionLedger = ledger.filter((c) => Object.values(keys).some((k) => c.customerRef.includes(`/${k}:`)));
  const upheldRefs = new Set(payments.filter((p) => upheld(p.shift, p.q)).map((p) => `${p.applicantId}/${p.reference}`));
  const wrong = objectionLedger.filter((c) => c.captures.length !== 1 || c.refunds.length !== (upheldRefs.has(c.customerRef) ? 1 : 0));
  report.step(
    `the gateway's ledger agrees: ${objectionLedger.length} objection payments, each captured once; refunds exactly on the ${upheldRefs.size} upheld ones`,
    objectionLedger.length === payments.length && wrong.length === 0,
    wrong.slice(0, 5),
  );
  const draft = await client.revisionDraft(keys[1]);
  report.step('the revised key draft for shift 1 applies the 4 upheld changes', draft.body?.upheld?.length === 4, draft.body?.publishWith?.reason);
}
