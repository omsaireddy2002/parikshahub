import { gunzipSync } from 'node:zlib';
import { enqueue, logger, now, type CandidatesRegisteredV1, type EventEnvelope, type NormalisationCompletedV1 } from '@pariksha/shared';
import type { Queue } from 'bullmq';
import type { TracedJobData } from '@pariksha/shared';
import type { Db, Tx } from './db';
import { sha256Hex, type ResultsStorage } from './storage';

/**
 * Results' inputs, all through events (it never reads another database):
 *  - CandidatesRegistered (allocation): name, date of birth, roll number;
 *  - NormalisationCompleted (scoring): a pointer to a snapshot file with every
 *    candidate's marks for that version, imported by a job (decision DR20).
 */

/** CandidatesRegistered consumer: upsert candidates (a redelivery or a re-registration is harmless). */
export async function onCandidatesRegistered(event: EventEnvelope, tx: Tx): Promise<void> {
  if (event.version !== 1) throw new Error(`unsupported CandidatesRegistered version ${event.version}`);
  const c = (event.payload as CandidatesRegisteredV1).candidates;
  if (c.length === 0) return;
  await tx.$executeRaw`
    INSERT INTO candidates (applicant_id, roll_number, name, date_of_birth, registered_at)
    SELECT id, roll, nm, dob::date, ${now()}
      FROM unnest(${c.map((x) => x.applicantId)}::uuid[], ${c.map((x) => x.rollNumber)}::text[],
                  ${c.map((x) => x.name)}::text[], ${c.map((x) => x.dateOfBirth)}::text[]) AS t(id, roll, nm, dob)
    ON CONFLICT (applicant_id) DO UPDATE SET name = EXCLUDED.name, date_of_birth = EXCLUDED.date_of_birth, roll_number = EXCLUDED.roll_number`;
}

export interface ImportJob {
  normalisationVersionId: string;
}

/** NormalisationCompleted consumer: record the snapshot, and import it after commit. */
export async function onNormalisationCompleted(event: EventEnvelope, tx: Tx, importQueue: Queue<TracedJobData<ImportJob>>) {
  if (event.version !== 1) throw new Error(`unsupported NormalisationCompleted version ${event.version}`);
  const p = event.payload as NormalisationCompletedV1;
  await tx.$executeRaw`
    INSERT INTO normalisation_snapshots (normalisation_version_id, version, key_version_ids, bucket, object_key, sha256, candidates, status, received_at)
    VALUES (${p.normalisationVersionId}::uuid, ${p.version}, ${JSON.stringify(p.keyVersionIds)}::jsonb, ${p.snapshotBucket}, ${p.snapshotKey},
            ${p.snapshotSha256}, ${p.candidates}, 'RECEIVED', ${now()})
    ON CONFLICT (normalisation_version_id) DO NOTHING`;
  return async () => enqueue(importQueue, 'import', { normalisationVersionId: p.normalisationVersionId }, { jobId: `import-${p.normalisationVersionId}` });
}

/**
 * Import job: download the snapshot, check its sha256 against the event, and
 * insert every mark in one transaction (all or nothing; a retry after a crash
 * starts clean because nothing was committed).
 */
export async function importSnapshot(db: Db, storage: ResultsStorage, normalisationVersionId: string): Promise<'imported' | 'skipped'> {
  const snap = await db.normalisationSnapshot.findUnique({ where: { normalisationVersionId } });
  if (!snap || snap.status === 'IMPORTED') return 'skipped';
  const bytes = await storage.get(snap.bucket, snap.objectKey);
  if (sha256Hex(bytes) !== snap.sha256) {
    await db.normalisationSnapshot.update({ where: { normalisationVersionId }, data: { status: 'FAILED', error: 'sha256 does not match the event' } });
    throw new Error(`snapshot ${snap.objectKey}: sha256 mismatch`);
  }
  const marks = gunzipSync(bytes)
    .toString('utf8')
    .split('\n')
    .filter((l) => l.length > 0)
    .map((l) => JSON.parse(l) as { applicantId: string; shift: number; rawQuarters: number; normalisedHundredths: number; wrong: number; sheetId: string });
  if (marks.length !== snap.candidates) throw new Error(`snapshot has ${marks.length} rows, event said ${snap.candidates}`);

  await db.$transaction(
    async (tx) => {
      for (let i = 0; i < marks.length; i += 10_000) {
        const m = marks.slice(i, i + 10_000);
        await tx.$executeRaw`
          INSERT INTO snapshot_marks (normalisation_version_id, applicant_id, shift, raw_quarters, normalised_hundredths, wrong, sheet_id)
          SELECT ${normalisationVersionId}::uuid, a, s, r, h, w, sh
            FROM unnest(${m.map((x) => x.applicantId)}::uuid[], ${m.map((x) => x.shift)}::int[], ${m.map((x) => x.rawQuarters)}::int[],
                        ${m.map((x) => x.normalisedHundredths)}::int[], ${m.map((x) => x.wrong)}::int[], ${m.map((x) => x.sheetId)}::text[]) AS t(a, s, r, h, w, sh)
          ON CONFLICT DO NOTHING`;
      }
      await tx.normalisationSnapshot.update({ where: { normalisationVersionId }, data: { status: 'IMPORTED', importedAt: now(), error: null } });
    },
    { timeout: 10 * 60_000 },
  );
  logger.info('normalisation snapshot imported', { normalisationVersionId, rows: marks.length });
  return 'imported';
}
