import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { UnrecoverableError } from 'bullmq';
import { Client } from 'minio';
import { currentTraceId, enqueue, logger, newTraceId, now, type EventEnvelope, type ResultPublishedV1 } from '@pariksha/shared';
import type { NotificationsConfig } from './config';
import type { Db, Tx } from './db';
import { enqueueSends, type NotificationQueues } from './queues';
import { primaryChannel, selections, type MeritLine } from './routing';

/**
 * A result revision went live (ResultPublished): notify every candidate and
 * every department.
 *
 *  consumer   records the revision and queues an import job (after commit)
 *  import     reads the revision's file from object storage (checksum checked),
 *             creates ONE primary notification per candidate (ON CONFLICT DO
 *             NOTHING on candidate+revision+channel) and one delivery per
 *             department, in one transaction, then queues the sends.
 * Re-running the import (crash, redelivery) creates nothing twice.
 */

export async function onResultPublished(event: EventEnvelope, tx: Tx, queues: NotificationQueues) {
  if (event.version !== 1) throw new Error(`unsupported ResultPublished version ${event.version}`);
  const p = event.payload as ResultPublishedV1;
  await tx.$executeRaw`
    INSERT INTO revision_notices (revision_id, revision_no, publication_id, candidates, sms_share, live_from, imported_at)
    VALUES (${p.revisionId}::uuid, ${p.revisionNo}, ${p.publicationId}::uuid, ${p.candidates}, 0, ${new Date(p.liveFrom)}, ${now()})
    ON CONFLICT (revision_id) DO NOTHING`;
  return async () => {
    await enqueue(queues.import, 'import', { revisionId: p.revisionId, archiveBucket: p.archiveBucket, archiveKey: p.archiveKey, rowsSha256: p.rowsSha256 }, {
      jobId: `import-${p.revisionId}`,
    });
  };
}

export function storageClient(): Client {
  const url = new URL(process.env.S3_ENDPOINT ?? 'http://localhost:9000');
  return new Client({
    endPoint: url.hostname,
    port: Number(url.port || 80),
    useSSL: url.protocol === 'https:',
    accessKey: process.env.S3_ACCESS_KEY ?? 'minioadmin',
    secretKey: process.env.S3_SECRET_KEY ?? 'minioadmin',
    region: 'us-east-1',
  });
}

/** One archived result row (written by the results service as ndjson.gz). */
export interface ArchiveRow extends MeritLine {
  dateOfBirth: string;
  shift: number;
  rawQuarters: number;
  wrong: number;
}

/** Same checksum as results' rowsSha256: proves the file is exactly the published revision. */
export function archiveSha256(rows: readonly ArchiveRow[]): string {
  const h = createHash('sha256');
  for (const r of [...rows].sort((a, b) => a.rank - b.rank)) {
    h.update(`${r.rank}|${r.applicantId}|${r.rollNumber}|${r.name}|${r.dateOfBirth}|${r.shift}|${r.rawQuarters}|${r.normalisedHundredths}|${r.wrong}\n`);
  }
  return h.digest('hex');
}

export async function readRevisionFile(s3: Client, bucket: string, key: string): Promise<ArchiveRow[]> {
  const stream = await s3.getObject(bucket, key);
  const chunks: Buffer[] = [];
  for await (const c of stream) chunks.push(c as Buffer);
  return gunzipSync(Buffer.concat(chunks)).toString('utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as ArchiveRow);
}

export async function importRevision(
  db: Db,
  deps: { queues: NotificationQueues; config: NotificationsConfig; readLines: (bucket: string, key: string) => Promise<ArchiveRow[]> },
  job: { revisionId: string; archiveBucket: string; archiveKey: string; rowsSha256: string },
) {
  const notice = await db.revisionNotice.findUniqueOrThrow({ where: { revisionId: job.revisionId } });
  const lines = await deps.readLines(job.archiveBucket, job.archiveKey);
  // A wrong or half-written file must never turn into notifications: fail loudly instead.
  if (job.rowsSha256 && archiveSha256(lines) !== job.rowsSha256) throw new UnrecoverableError(`revision file ${job.archiveKey} does not match its checksum`);
  const at = now();
  const smsShare = deps.config.smsShare;
  const routed = lines.map((l) => ({ ...l, channel: primaryChannel(l.applicantId, smsShare) }));

  // What each department receives for this revision, and whether it changed since the last one.
  const previous = await db.departmentDelivery.findMany({ where: { revisionNo: { lt: notice.revisionNo } }, orderBy: { revisionNo: 'desc' } });
  const lastHash = new Map<string, string>();
  for (const d of previous) if (!lastHash.has(d.departmentCode)) lastHash.set(d.departmentCode, (d.payload as { selectionHash: string }).selectionHash);
  const perDept = selections(lines, deps.config.departments);

  await db.$transaction(
    async (tx) => {
      await tx.revisionNotice.update({ where: { revisionId: job.revisionId }, data: { candidates: lines.length, smsShare } });
      for (let i = 0; i < routed.length; i += 10_000) {
        const part = routed.slice(i, i + 10_000);
        await tx.$executeRaw`
          INSERT INTO notifications (id, candidate_id, roll_number, revision_id, revision_no, channel, purpose, status, queued_at)
          SELECT gen_random_uuid(), c, r, ${job.revisionId}::uuid, ${notice.revisionNo}, ch::"Channel", 'PRIMARY', 'QUEUED'::"NotificationStatus", ${at}
            FROM unnest(${part.map((x) => x.applicantId)}::uuid[], ${part.map((x) => x.rollNumber)}::text[], ${part.map((x) => x.channel)}::text[]) AS t(c, r, ch)
          ON CONFLICT (candidate_id, revision_id, channel) DO NOTHING`;
      }
      for (const [code, selected] of perDept) {
        const list = selected.map((s) => ({ rank: s.rank, rollNumber: s.rollNumber, name: s.name, normalisedMarks: s.normalisedHundredths / 100 }));
        const selectionHash = createHash('sha256').update(JSON.stringify(list)).digest('hex');
        const payload = {
          departmentCode: code,
          revisionNo: notice.revisionNo,
          revisionId: job.revisionId,
          publishedAt: notice.liveFrom.toISOString(),
          changedSincePrevious: lastHash.has(code) ? lastHash.get(code) !== selectionHash : true,
          selectionHash,
          selected: list,
        };
        await tx.$executeRaw`
          INSERT INTO department_deliveries (id, department_code, revision_id, revision_no, payload, status, next_attempt_at, created_at)
          VALUES (gen_random_uuid(), ${code}, ${job.revisionId}::uuid, ${notice.revisionNo}, ${JSON.stringify(payload)}::jsonb, 'PENDING'::"DeliveryStatus", ${at}, ${at})
          ON CONFLICT (department_code, revision_id) DO NOTHING`;
      }
    },
    { timeout: 10 * 60_000 },
  );

  // Queue every still-QUEUED notification of this revision (covers a retry after a crash too).
  const traceId = currentTraceId() ?? newTraceId();
  for (const channel of ['SMS', 'WHATSAPP'] as const) {
    const ids = (await db.notification.findMany({ where: { revisionId: job.revisionId, channel, status: 'QUEUED' }, select: { id: true } })).map((n) => n.id);
    await enqueueSends(deps.queues, channel, ids, traceId);
  }
  logger.info('revision notifications created', { revisionNo: notice.revisionNo, candidates: lines.length, sms: routed.filter((r) => r.channel === 'SMS').length });
  return { candidates: lines.length };
}
