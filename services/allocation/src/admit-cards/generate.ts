import { EVENT_TYPES, createEvent, logger, now, writeOutbox, type AdmitCardIssuedV1 } from '@pariksha/shared';
import type { Db } from '../db';
import type { AdmitCardConfig } from './config';
import { verifyUrl } from './qr';
import { renderAdmitCard } from './render';
import { toRecord, type StatusCache } from './status-cache';
import { Storage } from './storage';

export interface GenerateDeps {
  db: Db;
  storage: Storage;
  cache: StatusCache;
  config: AdmitCardConfig;
}

/**
 * Render one card, upload it, mark it GENERATED. Safe to run any number of
 * times, concurrently, for the same card:
 *  - only a PENDING card is rendered;
 *  - the object key is deterministic ({applicantId}/v{version}.pdf), so a
 *    second upload overwrites the first instead of making a duplicate;
 *  - the status change is a conditional UPDATE (still PENDING, same version),
 *    so exactly one attempt wins, and only the winner announces
 *    AdmitCardIssued (in the same transaction, via the outbox).
 * A card superseded while it was being rendered loses the conditional update
 * and is simply left SUPERSEDED.
 */
export async function generateCard(deps: GenerateDeps, cardId: string): Promise<'generated' | 'skipped'> {
  const card = await deps.db.admitCard.findUnique({ where: { id: cardId } });
  if (!card || card.status !== 'PENDING') return 'skipped';

  try {
    const photo = await deps.storage.getPhoto(card.photoKey);
    const pdf = await renderAdmitCard(card, photo, verifyUrl(deps.config.publicBaseUrl, deps.config.qrSecret, card.id, card.version));
    const objectKey = Storage.cardKey(card.applicantId, card.version);
    await deps.storage.putCard(objectKey, pdf);

    const issuedAt = now();
    const won = await deps.db.$transaction(async (tx) => {
      const { count } = await tx.admitCard.updateMany({
        where: { id: card.id, status: 'PENDING', version: card.version },
        data: { status: 'GENERATED', objectKey, generatedAt: issuedAt, lastError: null },
      });
      if (count === 1) {
        const payload: AdmitCardIssuedV1 = {
          cardId: card.id,
          applicantId: card.applicantId,
          version: card.version,
          previousVersion: card.version > 1 ? card.version - 1 : null,
          runId: card.runId,
          centreId: card.centreId,
          shift: card.shift,
          issuedAt: issuedAt.toISOString(),
        };
        await writeOutbox(tx, createEvent({ type: EVENT_TYPES.AdmitCardIssued, version: 1, producer: 'allocation', payload }));
      }
      return count === 1;
    });
    if (!won) return 'skipped';
    await deps.cache.write(toRecord({ ...card, status: 'GENERATED', objectKey, generatedAt: issuedAt })).catch(() => undefined);
    return 'generated';
  } catch (err) {
    await deps.db.admitCard
      .updateMany({ where: { id: card.id, status: 'PENDING' }, data: { attempts: { increment: 1 }, lastError: (err as Error).message.slice(0, 500) } })
      .catch(() => undefined);
    throw err;
  }
}

export interface ChunkOptions {
  /** Cards rendered at the same time within one job (PDF work is CPU, uploads are I/O). */
  parallel?: number;
  /** Test hook, called after each generated card (tests throw here to simulate a crash). */
  onCardGenerated?: (generatedSoFar: number) => void;
}

/**
 * One bulk job: every still-PENDING card of one chunk. A retry after a crash
 * finds only the cards that were not finished. If any card fails, the job
 * fails after trying the rest, so BullMQ retries just the leftovers.
 */
export async function processChunk(deps: GenerateDeps, batchId: string, chunkNo: number, opts: ChunkOptions = {}) {
  const pending = await deps.db.admitCard.findMany({
    where: { batchId, chunkNo, status: 'PENDING' },
    orderBy: { applicantId: 'asc' },
    select: { id: true },
  });
  const summary = { pending: pending.length, generated: 0, skipped: 0, failed: 0 };
  let next = 0;
  const workers = Array.from({ length: Math.min(opts.parallel ?? 4, pending.length) }, async () => {
    while (next < pending.length) {
      const { id } = pending[next++];
      let outcome: 'generated' | 'skipped';
      try {
        outcome = await generateCard(deps, id);
      } catch (err) {
        summary.failed++;
        logger.warn('admit card generation failed', { cardId: id, err });
        continue;
      }
      summary[outcome]++;
      // Outside the try: a throw from the hook aborts the whole job, like a crash.
      if (outcome === 'generated') opts.onCardGenerated?.(summary.generated);
    }
  });
  await Promise.all(workers);
  if (summary.failed > 0) throw new Error(`${summary.failed} card(s) in chunk ${batchId}-${chunkNo} failed; will retry`);
  return summary;
}
