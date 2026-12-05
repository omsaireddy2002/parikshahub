import { logger, type AlertRaisedV1, type EventEnvelope } from '@pariksha/shared';
import type { Db, Tx } from './db';

/**
 * Alerts (Scenario 16): another service raised something a person must act
 * on (e.g. a corrupt answer sheet). It is stored here so it can be shown to
 * the right role, and logged at error level with the trace ID of the event.
 */
export async function onAlertRaised(event: EventEnvelope, tx: Tx) {
  if (event.version !== 1) throw new Error(`unsupported AlertRaised version ${event.version}`);
  const a = event.payload as AlertRaisedV1;
  await tx.alert.create({
    data: {
      alertType: a.alertType,
      severity: a.severity,
      audience: a.audience,
      message: a.message,
      details: a.details as object,
      traceId: event.traceId,
      raisedAt: new Date(a.raisedAt),
    },
  });
  logger.error('alert raised', { alertType: a.alertType, audience: a.audience, message: a.message, producer: event.producer, details: a.details });
}

/** Newest first. A role other than CONTROLLER (who sees all) only sees its own audience. */
export async function listAlerts(db: Db, audience: string | null, limit = 100) {
  const rows = await db.alert.findMany({ where: audience ? { audience } : {}, orderBy: { id: 'desc' }, take: limit });
  return rows.map((r) => ({ ...r, id: Number(r.id) }));
}
