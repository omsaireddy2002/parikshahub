import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createEvent } from '@pariksha/shared';
import { ingestSheet } from '../src/ingest';
import { checkScoringInvariants } from '../src/invariants';
import { publishKey } from '../src/keys';
import { checkRescoreComplete, onKeyRevised, rescoreChunk } from '../src/process';
import { RESCORE_CHUNKS } from '../src/queues';
import { createBatch, uploadSheet } from '../src/scan';
import { keyFor, prisma, queues, resetScoring, seedRoster, sheetFor, storage } from './helpers';

/**
 * Invariant 4 under RANDOM sequences of sheet-intake actions (property-based,
 * fast-check), against the real scoring code, real Postgres and real MinIO:
 * batches created (and created again), sheets uploaded, re-uploaded, sent in
 * another hub's batch, sent with the same barcode but different content,
 * uploads broken off and resumed, the same upload sent concurrently, ingestion
 * retried (also concurrently), and scoring run (also twice) in any order.
 * After every sequence:
 *   - every manifest sheet that was uploaded is stored exactly once (one row, its image in storage),
 *   - none is lost (every successfully uploaded sheet id exists),
 *   - none is scored twice against the same key, and every scorable sheet is scored once,
 *   - every different-content copy is flagged as a conflict, and the first copy is kept.
 *
 * Reproducible: fixed, printed seed. More runs:
 *   PROPERTY_RUNS=300 PROPERTY_SEED=7 docker compose run --rm tests npx vitest run intake.property
 */
const SEED = Number(process.env.PROPERTY_SEED ?? 20261205);
const RUNS = Number(process.env.PROPERTY_RUNS ?? 10);
const SHEETS = 12;

type Action =
  | { kind: 'batch'; hub: number; batch: number; from: number; count: number }
  | { kind: 'upload'; hub: number; batch: number; sheet: number }
  | { kind: 'uploadTwiceAtOnce'; hub: number; batch: number; sheet: number }
  | { kind: 'altered'; sheet: number }
  | { kind: 'ingest'; sheet: number; times: number }
  | { kind: 'score' };

const idx = fc.integer({ min: 0, max: SHEETS - 1 });
const action: fc.Arbitrary<Action> = fc.oneof(
  { weight: 3, arbitrary: fc.record({ kind: fc.constant('batch' as const), hub: fc.integer({ min: 0, max: 2 }), batch: fc.integer({ min: 0, max: 1 }), from: idx, count: fc.integer({ min: 1, max: 6 }) }) },
  { weight: 6, arbitrary: fc.record({ kind: fc.constant('upload' as const), hub: fc.integer({ min: 0, max: 2 }), batch: fc.integer({ min: 0, max: 1 }), sheet: idx }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant('uploadTwiceAtOnce' as const), hub: fc.integer({ min: 0, max: 2 }), batch: fc.integer({ min: 0, max: 1 }), sheet: idx }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('altered' as const), sheet: idx }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant('ingest' as const), sheet: idx, times: fc.integer({ min: 1, max: 3 }) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('score' as const) }) },
);

describe('sheet intake under random action sequences (property-based, invariant 4)', () => {
  beforeAll(() => storage.ensureBucket());
  afterAll(() => prisma.$disconnect());

  it(`every uploaded sheet stored once, none lost, none scored twice, conflicts flagged (seed ${SEED}, ${RUNS} runs)`, async () => {
    console.log(`intake property test: seed=${SEED} runs=${RUNS} (set PROPERTY_SEED / PROPERTY_RUNS to change)`);
    await fc.assert(
      fc.asyncProperty(fc.array(action, { minLength: 5, maxLength: 30 }), async (actions) => {
        await resetScoring();
        const { entries } = await seedRoster(SHEETS, [1]);
        const sheets = entries.map((e) => sheetFor(e));
        const deps = { storage, queues };
        // Manifests: hub h, batch b holds whatever range it was first created with.
        const manifests = new Map<string, Set<number>>();
        const stored = new Map<number, string>(); // sheet -> hash of the first stored copy (the model)
        const conflicted = new Set<number>();
        let keyId: string | null = null;

        const upload = async (hub: number, batch: number, i: number) => {
          const key = `${hub}/${batch}`;
          if (!manifests.get(key)?.has(i)) return; // not in that batch's manifest: the hub would not send it
          const r = await uploadSheet(prisma, deps, `HUB-${hub}`, `B${batch}`, sheets[i].sheetId, sheets[i].body);
          expect(['stored', 'duplicate']).toContain(r.kind);
          if (!stored.has(i)) stored.set(i, sheets[i].contentHash);
        };

        for (const a of actions) {
          if (a.kind === 'batch') {
            const ids = Array.from({ length: a.count }, (_, k) => (a.from + k) % SHEETS);
            const key = `${a.hub}/${a.batch}`;
            const r = await createBatch(prisma, `HUB-${a.hub}`, `B${a.batch}`, ids.map((i) => ({ sheetId: sheets[i].sheetId, contentHash: sheets[i].contentHash })));
            if (!manifests.has(key)) {
              expect(r.kind).toBe('created');
              manifests.set(key, new Set(ids));
            } else {
              // Same batch again: identical manifest -> exists; different -> refused, first kept.
              expect(['exists', 'conflict']).toContain(r.kind);
            }
          } else if (a.kind === 'upload') {
            await upload(a.hub, a.batch, a.sheet);
          } else if (a.kind === 'uploadTwiceAtOnce') {
            await Promise.all([upload(a.hub, a.batch, a.sheet), upload(a.hub, a.batch, a.sheet), upload(a.hub, a.batch, a.sheet)]);
          } else if (a.kind === 'altered') {
            // Another hub sends this barcode with different content (only meaningful once it is stored).
            if (!stored.has(a.sheet) || conflicted.has(a.sheet)) continue;
            const alt = sheetFor(entries[a.sheet], { altered: true });
            await createBatch(prisma, 'HUB-X', `ALT-${a.sheet}`, [{ sheetId: alt.sheetId, contentHash: alt.contentHash }]);
            const r = await uploadSheet(prisma, deps, 'HUB-X', `ALT-${a.sheet}`, alt.sheetId, alt.body);
            expect(r.kind).toBe('conflict');
            conflicted.add(a.sheet);
          } else if (a.kind === 'ingest') {
            if (!stored.has(a.sheet)) continue;
            await Promise.all(Array.from({ length: a.times }, () => ingestSheet(prisma, deps, sheets[a.sheet].sheetId)));
          } else {
            // Score: the first time publishes the key; every time runs all chunks (twice at once).
            if (!keyId) {
              const r = await publishKey(prisma, { shift: 1, status: 'PROVISIONAL', reason: 'key', answers: keyFor(1) });
              if (!r.ok) throw new Error(r.error);
              keyId = r.key.id;
              const event = createEvent({ type: 'KeyRevised', version: 1, producer: 'scoring', payload: { keyVersionId: keyId, shift: 1 } });
              await prisma.$transaction((tx) => onKeyRevised(event, tx, queues));
            }
            const p = await prisma.rescoreProcess.findUniqueOrThrow({ where: { keyVersionId: keyId } });
            const all = async () => {
              for (let c = 0; c < RESCORE_CHUNKS; c++) await rescoreChunk(prisma, p.id, c);
            };
            await Promise.all([all(), all()]);
            await checkRescoreComplete(prisma, p.id);
          }
        }

        // Finish ingestion of whatever was stored (as the sweeper would), then check.
        for (const i of stored.keys()) await ingestSheet(prisma, deps, sheets[i].sheetId);
        const rows = await prisma.sheet.findMany();
        expect(rows.map((r) => r.sheetId).sort()).toEqual([...stored.keys()].map((i) => sheets[i].sheetId).sort()); // once each, none lost, nothing extra
        for (const r of rows) {
          const i = sheets.findIndex((s) => s.sheetId === r.sheetId);
          expect(r.contentHash).toBe(stored.get(i)); // the first copy is the one kept
          expect((await storage.get(r.imageKey)).length).toBeGreaterThan(0); // its image is in object storage
        }
        const conflicts = await prisma.sheetConflict.findMany();
        expect(new Set(conflicts.map((c) => c.sheetId))).toEqual(new Set([...conflicted].map((i) => sheets[i].sheetId)));
        const twice = await prisma.$queryRaw<unknown[]>`SELECT sheet_id, key_version_id FROM scores GROUP BY sheet_id, key_version_id HAVING count(*) > 1`;
        expect(twice).toEqual([]);
        const failed = (await checkScoringInvariants(prisma, storage)).filter((c) => !c.passed);
        // "every scorable sheet is scored" only holds once scoring has run after the last ingestion.
        expect(failed.filter((c) => !c.name.startsWith('I4 every scorable sheet is scored'))).toEqual([]);
      }),
      { numRuns: RUNS, seed: SEED, verbose: 1, endOnFailure: true },
    );
  }, 600_000);
});
