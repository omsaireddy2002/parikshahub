import { departmentSecret, logger, now, signWebhook } from '@pariksha/shared';
import type { NotificationsConfig } from './config';
import type { Db } from './db';
import { departmentCode } from './routing';

/**
 * Department webhooks (Scenario 14, department part).
 *
 * The outbox per department is the department_deliveries table: one row per
 * department per revision. The dispatcher only ever attempts the OLDEST
 * pending row of each department, so a department receives revisions strictly
 * in order, even after being down for a day. Each attempt is signed afresh
 * (HMAC over timestamp + body, see docs/events.md). Back-off doubles from 30 s
 * up to 1 hour between attempts, for up to 3 days; then the delivery is FAILED
 * and an alert is raised for a person to follow up.
 */

const MAX_BACKOFF_MS = 60 * 60_000;
const GIVE_UP_AFTER_MS = 3 * 24 * 60 * 60_000;

export async function ensureDepartments(db: Db, config: NotificationsConfig): Promise<void> {
  for (let i = 1; i <= config.departments; i++) {
    const code = departmentCode(i);
    const data = {
      name: `Department ${String(i).padStart(2, '0')} (demo)`,
      endpointUrl: `${config.departmentSimUrl}/departments/${code}/notifications`,
      secret: departmentSecret(config.departmentSecretSeed, code),
    };
    await db.department.upsert({ where: { code }, create: { code, ...data }, update: data });
  }
}

export function backoffMs(attempts: number): number {
  return Math.min(30_000 * 2 ** Math.max(0, attempts - 1), MAX_BACKOFF_MS);
}

/** One pass: for each department, try its oldest pending delivery if it is due. */
export async function dispatchDepartmentDeliveries(db: Db, send: typeof fetch = fetch) {
  const heads = await db.$queryRaw<{ id: string }[]>`
    SELECT DISTINCT ON (department_code) id::text FROM department_deliveries
     WHERE status = 'PENDING' ORDER BY department_code, revision_no`;
  const summary = { attempted: 0, delivered: 0, failed: 0, gaveUp: 0 };
  for (const { id } of heads) {
    await db.$transaction(
      async (tx) => {
        // Lock this delivery so two workers never send it at the same moment.
        const locked = await tx.$queryRaw<{ id: string }[]>`
          SELECT id::text FROM department_deliveries WHERE id = ${id}::uuid AND status = 'PENDING' AND next_attempt_at <= ${now()}
             FOR UPDATE SKIP LOCKED`;
        if (locked.length === 0) return;
        const d = await tx.departmentDelivery.findUniqueOrThrow({ where: { id } });
        const dept = await tx.department.findUniqueOrThrow({ where: { code: d.departmentCode } });
        summary.attempted++;
        const body = JSON.stringify({ deliveryId: d.id, ...(d.payload as object) });
        const ts = Math.floor(Date.now() / 1000); // real time: a transport timestamp, not business time
        let error: string | null = null;
        try {
          const res = await send(dept.endpointUrl, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-ph-timestamp': String(ts),
              'x-ph-signature': signWebhook(dept.secret, ts, body),
              'x-ph-revision': String(d.revisionNo),
              'x-ph-delivery': d.id,
            },
            body,
            signal: AbortSignal.timeout(10_000),
          });
          if (!res.ok) error = `HTTP ${res.status}`;
        } catch (err) {
          error = (err as Error).message;
        }
        if (!error) {
          await tx.departmentDelivery.update({ where: { id }, data: { status: 'DELIVERED', deliveredAt: now(), attempts: { increment: 1 }, lastError: null } });
          summary.delivered++;
          return;
        }
        const attempts = d.attempts + 1;
        const tooOld = now().getTime() - d.createdAt.getTime() > GIVE_UP_AFTER_MS;
        await tx.departmentDelivery.update({
          where: { id },
          data: { attempts, lastError: error.slice(0, 300), nextAttemptAt: new Date(now().getTime() + backoffMs(attempts)), status: tooOld ? 'FAILED' : 'PENDING' },
        });
        if (tooOld) {
          summary.gaveUp++;
          await tx.alert.create({
            data: {
              alertType: 'DEPARTMENT_DELIVERY_FAILED',
              severity: 'error',
              audience: 'CONTROLLER',
              message: `${d.departmentCode} has not accepted revision ${d.revisionNo} for 3 days: contact the department.`,
              details: { departmentCode: d.departmentCode, revisionNo: d.revisionNo, lastError: error },
              raisedAt: now(),
            },
          });
          logger.error('department delivery given up', { departmentCode: d.departmentCode, revisionNo: d.revisionNo, error });
        } else {
          summary.failed++;
          logger.warn('department delivery failed; will retry', { departmentCode: d.departmentCode, revisionNo: d.revisionNo, attempts, error });
        }
      },
      { timeout: 30_000 },
    );
  }
  return summary;
}
