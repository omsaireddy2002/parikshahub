import { EVENT_TYPES, createEvent, now, writeOutbox, type KeyRevisedV1 } from '@pariksha/shared';
import { Prisma, type AnswerKeyVersion } from '../generated/prisma';
import type { Db, Tx } from './db';
import { validateKey, type KeyEntry } from './rules';

/**
 * Answer keys are versioned DATA. Publishing never edits a key: it adds the
 * next version for the shift and announces KeyRevised (outbox, same
 * transaction), which starts a re-scoring process for that shift.
 */
export async function publishKey(
  db: Db,
  input: { shift: number; status: 'PROVISIONAL' | 'FINAL'; reason: string; answers: unknown },
): Promise<{ ok: true; key: AnswerKeyVersion } | { ok: false; error: string }> {
  if (![1, 2, 3].includes(input.shift)) return { ok: false, error: 'shift must be 1, 2 or 3' };
  if (input.status !== 'PROVISIONAL' && input.status !== 'FINAL') return { ok: false, error: 'status must be PROVISIONAL or FINAL' };
  if (typeof input.reason !== 'string' || input.reason.trim().length === 0) return { ok: false, error: 'reason is required' };
  const parsed = validateKey(input.answers);
  if (!parsed.ok) return parsed;

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const key = await db.$transaction(async (tx) => {
        const latest = await latestKey(tx, input.shift);
        if (latest?.status === 'FINAL') throw new KeyRejected('the final key for this shift is already published');
        const created = await tx.answerKeyVersion.create({
          data: {
            shift: input.shift,
            version: (latest?.version ?? 0) + 1,
            status: input.status,
            answers: parsed.key as unknown as Prisma.InputJsonValue,
            reason: input.reason.trim(),
            publishedAt: now(),
          },
        });
        const payload: KeyRevisedV1 = {
          keyVersionId: created.id,
          shift: created.shift,
          version: created.version,
          status: created.status,
          previousKeyVersionId: latest?.id ?? null,
          reason: created.reason,
          publishedAt: created.publishedAt.toISOString(),
        };
        await writeOutbox(tx, createEvent({ type: EVENT_TYPES.KeyRevised, version: 1, producer: 'scoring', payload }));
        return created;
      });
      return { ok: true, key };
    } catch (err) {
      if (err instanceof KeyRejected) return { ok: false, error: err.message };
      // Two publishes for the same shift at once: the unique (shift, version) lets one win; retry the other.
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') continue;
      throw err;
    }
  }
  return { ok: false, error: 'concurrent publication; try again' };
}

class KeyRejected extends Error {}

export async function latestKey(db: Db | Tx, shift: number): Promise<AnswerKeyVersion | null> {
  return db.answerKeyVersion.findFirst({ where: { shift }, orderBy: { version: 'desc' } });
}

export function keyEntries(k: AnswerKeyVersion): KeyEntry[] {
  return k.answers as unknown as KeyEntry[];
}
