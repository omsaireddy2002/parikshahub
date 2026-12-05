import type { Client } from './client';
import type { Report } from './report';

/**
 * Check every invariant the system can currently report on, through its
 * documented interfaces. Run after every scenario.
 *
 * Invariants 2, 3 and 8 come from allocation, 4 and 5 from scoring, 6 and 7 from results,
 * 9 from notifications (GET /internal/invariants).
 * Invariant 1 is checked twice, from two independent sources:
 *  - payments' own records (GET /internal/invariants), and
 *  - the money as the gateway saw it (simulator ledger): per applicant, at
 *    most one capture that was not refunded, and no charge refunded twice.
 */
export async function checkInvariants(client: Client, report: Report): Promise<void> {
  // Let any refunds the scenario triggered go out first (the worker would do
  // this on its schedule; we do not want to wait for it).
  for (let i = 0; i < 5; i++) {
    const r = await client.processRefundsNow();
    if (r.status !== 200 || (r.body.refunded === 0 && r.body.failed === 0)) break;
  }

  const payments = await client.paymentsInvariants();
  if (payments.status !== 200) {
    report.invariant('I1 payments invariants endpoint reachable', false, payments);
  } else {
    for (const c of payments.body.checks as { name: string; passed: boolean; violations: unknown[] }[]) {
      report.invariant(`I1 [payments] ${c.name}`, c.passed, c.violations.slice(0, 5));
    }
  }

  const allocation = await client.allocationInvariants();
  if (allocation.status !== 200) {
    report.invariant('I2/I3 allocation invariants endpoint reachable', false, allocation);
  } else {
    for (const c of allocation.body.checks as { name: string; passed: boolean; violations: unknown[] }[]) {
      report.invariant(`[allocation] ${c.name}`, c.passed, c.violations.slice(0, 5));
    }
  }

  const scoring = await client.scoringInvariants();
  if (scoring.status !== 200) {
    report.invariant('I4/I5 scoring invariants endpoint reachable', false, scoring);
  } else {
    for (const c of scoring.body.checks as { name: string; passed: boolean; violations: unknown[] }[]) {
      report.invariant(`[scoring] ${c.name}`, c.passed, c.violations.slice(0, 5));
    }
  }

  const results = await client.resultsInvariants();
  if (results.status !== 200) {
    report.invariant('I6/I7 results invariants endpoint reachable', false, results);
  } else {
    for (const c of results.body.checks as { name: string; passed: boolean; violations: unknown[] }[]) {
      report.invariant(`[results] ${c.name}`, c.passed, c.violations.slice(0, 5));
    }
  }

  const notifications = await client.notificationsInvariants();
  if (notifications.status !== 200) {
    report.invariant('I9 notifications invariants endpoint reachable', false, notifications);
  } else {
    for (const c of notifications.body.checks as { name: string; passed: boolean; violations: unknown[] }[]) {
      report.invariant(`[notifications] ${c.name}`, c.passed, c.violations.slice(0, 5));
    }
  }

  const ledger = await client.gatewayLedger();
  const customers = (ledger.body?.customers ?? []) as {
    customerRef: string;
    captures: { gatewayTxnId: string }[];
    refunds: { gatewayTxnId: string }[];
  }[];
  const overCharged = customers.filter((c) => c.captures.length - new Set(c.refunds.map((r) => r.gatewayTxnId)).size > 1);
  const refundedTwice = customers.filter((c) => c.refunds.length !== new Set(c.refunds.map((r) => r.gatewayTxnId)).size);
  report.invariant('I1 [gateway ledger] no applicant charged more than once net of refunds', overCharged.length === 0, overCharged.slice(0, 5));
  report.invariant('I1 [gateway ledger] no charge refunded more than once', refundedTwice.length === 0, refundedTwice.slice(0, 5));
}
