import type { Db } from './db';

export interface InvariantCheck {
  name: string;
  passed: boolean;
  violations: unknown[];
}

/**
 * Invariant 9 from the notifications service's own records:
 *  - at most one notification per candidate, per revision, per channel
 *    (also enforced by a unique index; checked here so a report proves it),
 *  - every department delivery that was delivered went out in revision order
 *    (no department got revision n+1 before revision n).
 */
export async function checkNotificationInvariants(db: Db): Promise<InvariantCheck[]> {
  const check = (name: string, violations: unknown[]): InvariantCheck => ({ name, passed: violations.length === 0, violations });
  const duplicates = await db.$queryRaw<unknown[]>`
    SELECT candidate_id::text, revision_id::text, channel::text, count(*)::int AS n FROM notifications
     GROUP BY candidate_id, revision_id, channel HAVING count(*) > 1 LIMIT 20`;
  const outOfOrder = await db.$queryRaw<unknown[]>`
    SELECT a.department_code, a.revision_no AS later, b.revision_no AS earlier
      FROM department_deliveries a JOIN department_deliveries b
        ON a.department_code = b.department_code AND a.revision_no > b.revision_no
     WHERE a.status = 'DELIVERED' AND b.status = 'DELIVERED' AND a.delivered_at < b.delivered_at LIMIT 20`;
  return [
    check('9: one notification per candidate per revision per channel', duplicates),
    check('9: department webhooks delivered in revision order', outOfOrder),
  ];
}
