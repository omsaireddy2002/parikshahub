import { createHash } from 'node:crypto';
import { logger, now } from '@pariksha/shared';
import type { Db } from './db';
import { enqueueIngest, type ScoringQueues } from './queues';
import { SheetStorage, sha256Hex } from './storage';

/**
 * Receiving answer sheets from the district hubs (Scenario 7, invariant 4).
 *
 *  1. POST a batch manifest: hubId, batchId, [sheetId + sha256 of the image].
 *     Same (hubId, batchId) with the same manifest again = no-op.
 *  2. PUT each sheet on its own. A broken upload resumes by asking the batch
 *     status for the missing sheets and uploading only those.
 *  3. A sheet id (the barcode) is stored once, ever:
 *       new id                        -> stored, image in MinIO, ingestion job queued
 *       known id, same content hash   -> no-op (re-upload, same batch twice, other batch)
 *       known id, different hash      -> NOT replaced; recorded as a conflict for a person
 */

const SHEET_ID = /^[A-Za-z0-9._-]{1,64}$/;
const HASH = /^[0-9a-f]{64}$/;

export interface ManifestEntry {
  sheetId: string;
  contentHash: string;
}

export function manifestHash(sheets: ManifestEntry[]): string {
  const lines = [...sheets].sort((a, b) => (a.sheetId < b.sheetId ? -1 : 1)).map((s) => `${s.sheetId}:${s.contentHash}`);
  return createHash('sha256').update(lines.join('\n')).digest('hex');
}

export type CreateBatchResult =
  | { kind: 'created' | 'exists'; sheetCount: number }
  | { kind: 'invalid'; error: string }
  | { kind: 'conflict'; error: string };

export async function createBatch(db: Db, hubId: string, batchId: string, sheets: unknown): Promise<CreateBatchResult> {
  if (!SHEET_ID.test(hubId) || !SHEET_ID.test(batchId)) return { kind: 'invalid', error: 'hubId and batchId: 1-64 of A-Z a-z 0-9 . _ -' };
  if (!Array.isArray(sheets) || sheets.length === 0 || sheets.length > 20_000) return { kind: 'invalid', error: 'sheets: 1 to 20,000 entries' };
  const entries = sheets as ManifestEntry[];
  if (!entries.every((s) => SHEET_ID.test(s?.sheetId) && HASH.test(s?.contentHash))) {
    return { kind: 'invalid', error: 'each sheet needs sheetId and contentHash (sha256 hex)' };
  }
  if (new Set(entries.map((s) => s.sheetId)).size !== entries.length) return { kind: 'invalid', error: 'duplicate sheetId in manifest' };
  const hash = manifestHash(entries);

  return db.$transaction(async (tx) => {
    const inserted = await tx.$executeRaw`
      INSERT INTO scan_batches (hub_id, batch_id, manifest_hash, sheet_count, created_at)
      VALUES (${hubId}, ${batchId}, ${hash}, ${entries.length}, ${now()})
      ON CONFLICT (hub_id, batch_id) DO NOTHING`;
    if (inserted === 0) {
      const existing = await tx.scanBatch.findUniqueOrThrow({ where: { hubId_batchId: { hubId, batchId } } });
      if (existing.manifestHash !== hash) return { kind: 'conflict' as const, error: 'this batch id already exists with a different manifest' };
      return { kind: 'exists' as const, sheetCount: existing.sheetCount };
    }
    for (let i = 0; i < entries.length; i += 5000) {
      const chunk = entries.slice(i, i + 5000);
      await tx.$executeRaw`
        INSERT INTO manifest_items (hub_id, batch_id, sheet_id, content_hash)
        SELECT ${hubId}, ${batchId}, s, h FROM unnest(${chunk.map((e) => e.sheetId)}::text[], ${chunk.map((e) => e.contentHash)}::text[]) AS t(s, h)`;
    }
    return { kind: 'created' as const, sheetCount: entries.length };
  }, { timeout: 60_000 });
}

/** What the hub needs to resume: which manifest sheets the platform does not have yet. */
export async function batchStatus(db: Db, hubId: string, batchId: string) {
  const batch = await db.scanBatch.findUnique({ where: { hubId_batchId: { hubId, batchId } } });
  if (!batch) return null;
  const rows = await db.$queryRaw<{ sheet_id: string; state: string }[]>`
    SELECT m.sheet_id,
           CASE WHEN s.sheet_id IS NULL THEN 'missing'
                WHEN s.content_hash = m.content_hash THEN 'received'
                -- Same id, different content: only "conflict" once that content was actually
                -- received and flagged; until then it is missing, so the hub still sends it.
                WHEN EXISTS (SELECT 1 FROM sheet_conflicts c WHERE c.sheet_id = m.sheet_id AND c.new_hash = m.content_hash) THEN 'conflict'
                ELSE 'missing' END AS state
      FROM manifest_items m LEFT JOIN sheets s ON s.sheet_id = m.sheet_id
     WHERE m.hub_id = ${hubId} AND m.batch_id = ${batchId}`;
  const missing = rows.filter((r) => r.state === 'missing').map((r) => r.sheet_id).sort();
  return {
    hubId,
    batchId,
    total: batch.sheetCount,
    received: rows.filter((r) => r.state === 'received').length,
    conflicts: rows.filter((r) => r.state === 'conflict').map((r) => r.sheet_id).sort(),
    missing,
  };
}

export interface SheetUpload {
  imageBase64: string;
  omr: { applicantId?: string; responses?: string; readable?: boolean };
}

export type UploadResult =
  | { kind: 'stored' | 'duplicate' }
  | { kind: 'conflict'; storedHash: string }
  | { kind: 'not_in_manifest' | 'hash_mismatch' | 'invalid'; error: string };

export async function uploadSheet(
  db: Db,
  deps: { storage: SheetStorage; queues: ScoringQueues },
  hubId: string,
  batchId: string,
  sheetId: string,
  body: SheetUpload,
): Promise<UploadResult> {
  if (typeof body?.imageBase64 !== 'string' || typeof body.omr !== 'object' || body.omr === null) {
    return { kind: 'invalid', error: 'body: { imageBase64, omr: { applicantId, responses, readable } }' };
  }
  const item = await db.manifestItem.findUnique({ where: { hubId_batchId_sheetId: { hubId, batchId, sheetId } } });
  if (!item) return { kind: 'not_in_manifest', error: 'this sheet is not in the batch manifest' };
  const bytes = Buffer.from(body.imageBase64, 'base64');
  const hash = sha256Hex(bytes);
  // The bytes we got are not the bytes the hub scanned: a transfer problem. The hub retries.
  if (hash !== item.contentHash) return { kind: 'hash_mismatch', error: 'image does not match the manifest hash; upload it again' };

  // Content-addressed: uploading the same image again rewrites the same object.
  const imageKey = SheetStorage.imageKey(hash);
  await deps.storage.put(imageKey, bytes);

  const bucket = parseInt(createHash('sha256').update(sheetId).digest('hex').slice(0, 8), 16) % 1024;
  const inserted = await db.$executeRaw`
    INSERT INTO sheets (sheet_id, content_hash, image_key, first_hub_id, first_batch_id, status, omr, bucket, received_at)
    VALUES (${sheetId}, ${hash}, ${imageKey}, ${hubId}, ${batchId}, 'RECEIVED', ${JSON.stringify(body.omr)}::jsonb, ${bucket}, ${now()})
    ON CONFLICT (sheet_id) DO NOTHING`;
  if (inserted === 1) {
    await enqueueIngest(deps.queues, sheetId); // the sweeper re-enqueues if this process dies right here
    return { kind: 'stored' };
  }

  const stored = await db.sheet.findUniqueOrThrow({ where: { sheetId }, select: { contentHash: true } });
  if (stored.contentHash === hash) return { kind: 'duplicate' };

  // Same barcode, different content: never replace silently. Keep both images, flag it.
  await db.$executeRaw`
    INSERT INTO sheet_conflicts (sheet_id, stored_hash, new_hash, new_image_key, hub_id, batch_id, received_at)
    VALUES (${sheetId}, ${stored.contentHash}, ${hash}, ${imageKey}, ${hubId}, ${batchId}, ${now()})
    ON CONFLICT (sheet_id, new_hash) DO NOTHING`;
  logger.warn('sheet id uploaded with different content: flagged for review', { sheetId, hubId, batchId });
  return { kind: 'conflict', storedHash: stored.contentHash };
}
