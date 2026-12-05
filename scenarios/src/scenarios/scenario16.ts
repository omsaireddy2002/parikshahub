import { waitFor } from '../client';
import type { ScenarioContext } from '../runner';
import { prepareRoster } from './scoring-common';

/**
 * Scenario 16: a corrupt answer sheet must not block the others, and the
 * scanning operator must be told.
 *
 *  1. A hub uploads a batch with 2 corrupt images among good ones.
 *  2. Every good sheet is ingested; the 2 corrupt ones are parked as CORRUPT.
 *  3. Scoring raises an AlertRaised event per corrupt sheet; notifications
 *     records it (with the trace ID) and shows it to the scanning operator,
 *     logged in with their own role.
 */
export const title = 'A corrupt sheet does not block the others, and the scanning operator is alerted';

export async function run(ctx: ScenarioContext): Promise<void> {
  const { client, report, seed } = ctx;
  await client.notificationsReset();
  const roster = await prepareRoster(ctx, 300);
  const def = await client.hubDefineBatch({ hubId: 'HUB-Z', batchId: 'Z-1', seed, offset: 0, limit: roster.size, corrupt: 2, unreadableRate: 0 });
  const corrupt = def.body.corrupt as string[];
  const up = await client.hubUpload('HUB-Z', 'Z-1');
  report.step(`hub uploads ${def.body.sheets} sheets, 2 of them with corrupt images`, up.status === 200 && corrupt.length === 2, up.body.results);

  const summary = await waitFor('every sheet to be ingested', async () => {
    const s = (await client.scanSummary()).body;
    return (s.sheets.RECEIVED ?? 0) === 0 && s.totalSheets === roster.size && s;
  }, 3 * 60_000);
  report.step(
    `the other ${roster.size - 2} sheets were ingested (${summary.sheets.SCORABLE ?? 0} scorable); the 2 corrupt ones are parked as CORRUPT`,
    (summary.sheets.CORRUPT ?? 0) === 2 && (summary.sheets.SCORABLE ?? 0) === roster.size - 2,
    summary.sheets,
  );

  const token = await client.login('scanner', 'Scanner@2026'); // demo-only login
  const alerts = await waitFor('the alerts to reach the scanning operator', async () => {
    const r = await client.alertsAs(token);
    const mine = (r.body ?? []).filter((a: any) => a.alertType === 'CORRUPT_SHEET' && corrupt.includes(a.details?.sheetId));
    return mine.length === 2 && mine;
  }, 60_000).catch(() => []);
  report.step(
    'the scanning operator (own login) sees one CORRUPT_SHEET alert per corrupt sheet, naming the sheet, hub and batch, with a trace ID',
    alerts.length === 2 && alerts.every((a: any) => a.audience === 'SCANNING_OPERATOR' && a.traceId && a.details.hubId === 'HUB-Z' && a.details.batchId === 'Z-1'),
    alerts.map((a: any) => ({ sheetId: a.details?.sheetId, message: a.message, traceId: a.traceId })),
  );
  const finance = await client.login('finance', 'Finance@2026');
  const denied = await client.alertsAs(finance);
  report.step('another role (finance) cannot read the alerts', denied.status === 403, denied.status);
}
