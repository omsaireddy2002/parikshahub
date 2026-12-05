import type Redis from 'ioredis';
import { allow, createServiceApp, devRoutesEnabled, ownApplicantOnly, requireInternalToken, userOf } from '@pariksha/shared';
import type { Db } from './db';
import { checkScoringInvariants } from './invariants';
import { keyEntries, publishKey } from './keys';
import { marksChanges } from './marks';
import { decideQuestion, fileObjections, objectionSummary, ObjectionRefused, revisionDraft } from './objections';
import { rescoreCounts } from './process';
import { publicationReadiness } from './readiness';
import type { ScoringQueues } from './queues';
import { currentRosterRun } from './roster';
import { batchStatus, createBatch, uploadSheet } from './scan';
import type { SheetStorage } from './storage';

export const FAULT_CHUNK_DELAY_KEY = 'scoring:fault:chunkDelayMs';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function createScoringApp(opts: { db: Db; redis: Redis; storage: SheetStorage; queues: ScoringQueues }) {
  const { db, redis, storage, queues } = opts;
  return createServiceApp({
    service: 'scoring',
    db,
    redis,
    jsonLimit: '5mb', // a 20,000-sheet manifest is about 3 MB
    registerRoutes: (app) => {
      // ---------------- Scanning hubs ----------------

      /** Create a batch with its manifest. Same batch again = no-op (200). */
      /** SCANNING_OPERATOR and CONTROLLER: every batch with its counts (hubs upload with the internal token). */
      app.get('/scan/batches', allow('SCANNING_OPERATOR', 'CONTROLLER'), async (_req, res) => {
        const rows = await db.$queryRaw<{ hub_id: string; batch_id: string; sheet_count: number; received: number; created_at: Date }[]>`
          SELECT b.hub_id, b.batch_id, b.sheet_count, b.created_at,
                 (SELECT count(*)::int FROM manifest_items m JOIN sheets s ON s.sheet_id = m.sheet_id AND s.content_hash = m.content_hash
                   WHERE m.hub_id = b.hub_id AND m.batch_id = b.batch_id) AS received
            FROM scan_batches b ORDER BY b.created_at DESC LIMIT 200`;
        res.json(rows.map((r) => ({ hubId: r.hub_id, batchId: r.batch_id, sheets: r.sheet_count, received: r.received, missing: r.sheet_count - r.received, createdAt: r.created_at })));
      });

      app.post('/scan/batches', allow('SCANNING_OPERATOR'), async (req, res) => {
        const { hubId, batchId, sheets } = (req.body ?? {}) as { hubId?: string; batchId?: string; sheets?: unknown };
        const r = await createBatch(db, String(hubId ?? ''), String(batchId ?? ''), sheets);
        if (r.kind === 'invalid') return void res.status(400).json({ error: r.error });
        if (r.kind === 'conflict') return void res.status(409).json({ error: r.error });
        res.status(r.kind === 'created' ? 201 : 200).json({ hubId, batchId, sheetCount: r.sheetCount, created: r.kind === 'created' });
      });

      /** Which manifest sheets are missing: what a hub resumes from after a broken upload. */
      app.get('/scan/batches/:hubId/:batchId', allow('SCANNING_OPERATOR', 'CONTROLLER'), async (req, res) => {
        const s = await batchStatus(db, req.params.hubId, req.params.batchId);
        if (!s) return void res.status(404).json({ error: 'no such batch' });
        res.json(s);
      });

      /** Upload one sheet: { imageBase64, omr: { applicantId, responses, readable } }. */
      app.put('/scan/batches/:hubId/:batchId/sheets/:sheetId', allow('SCANNING_OPERATOR'), async (req, res) => {
        const { hubId, batchId, sheetId } = req.params;
        const r = await uploadSheet(db, { storage, queues }, hubId, batchId, sheetId, req.body);
        if (r.kind === 'stored') return void res.status(201).json({ sheetId, result: 'stored' });
        if (r.kind === 'duplicate') return void res.status(200).json({ sheetId, result: 'duplicate' });
        if (r.kind === 'conflict') return void res.status(409).json({ sheetId, result: 'conflict_flagged_for_review', storedHash: r.storedHash });
        if (r.kind === 'not_in_manifest') return void res.status(404).json({ error: r.error });
        res.status(r.kind === 'hash_mismatch' ? 422 : 400).json({ error: 'error' in r ? r.error : 'invalid' });
      });

      // ---------------- Answer keys ----------------

      /** Publish the next key version for a shift (subject experts; internal token until role logins exist). */
      app.post('/keys', allow('SUBJECT_EXPERT'), async (req, res) => {
        const r = await publishKey(db, req.body ?? {});
        if (!r.ok) return void res.status(400).json({ error: r.error });
        res.status(201).json({ keyVersionId: r.key.id, shift: r.key.shift, version: r.key.version, status: r.key.status, objectionsCloseAt: r.key.objectionsCloseAt });
      });

      /** Every published version of a shift's key (keys are public once published). */
      app.get('/keys/:shift', async (req, res) => {
        const keys = await db.answerKeyVersion.findMany({ where: { shift: Number(req.params.shift) }, orderBy: { version: 'asc' } });
        res.json(keys.map((k) => ({ keyVersionId: k.id, shift: k.shift, version: k.version, status: k.status, reason: k.reason, publishedAt: k.publishedAt, answers: keyEntries(k) })));
      });

      // ---------------- Objections to a provisional key (Scenario 9) ----------------

      const refused = (res: import('express').Response, err: unknown) => {
        if (err instanceof ObjectionRefused) return void res.status(err.status).json({ error: err.message });
        throw err;
      };

      /**
       * File objections to questions of the candidate's own shift's provisional key: { questions: [12, 47] }.
       * The candidate is taken from the login (trusted tooling may name one with applicantId).
       * Then pay ₹100 per question through payments (purpose OBJECTION, reference returned here).
       */
      app.post('/objections', allow('CANDIDATE'), async (req, res) => {
        const user = userOf(req);
        const applicantId = user?.role === 'CANDIDATE' ? user.applicantId : String((req.body ?? {}).applicantId ?? '');
        if (!applicantId || !UUID.test(applicantId)) return void res.status(400).json({ error: 'applicantId required' });
        try {
          res.status(201).json(await fileObjections(db, applicantId, (req.body ?? {}).questions));
        } catch (err) {
          refused(res, err);
        }
      });

      app.get('/candidates/:applicantId/objections', allow('CANDIDATE', 'HELPDESK', 'SUBJECT_EXPERT'), ownApplicantOnly('applicantId'), async (req, res) => {
        if (!UUID.test(String(req.params.applicantId))) return void res.status(400).json({ error: 'invalid id' });
        res.json(await db.objection.findMany({ where: { applicantId: String(req.params.applicantId) }, orderBy: [{ keyVersionId: 'asc' }, { question: 'asc' }] }));
      });

      /** Per question: objections filed, paid, and the decision. */
      app.get('/keys/:keyVersionId/objections', allow('SUBJECT_EXPERT', 'CONTROLLER'), async (req, res) => {
        if (!UUID.test(String(req.params.keyVersionId))) return void res.status(400).json({ error: 'invalid id' });
        res.json(await objectionSummary(db, String(req.params.keyVersionId)));
      });

      /** Uphold or reject one question (after the window closes). Final; applies to every objection on it. */
      app.post('/keys/:keyVersionId/decisions', allow('SUBJECT_EXPERT'), async (req, res) => {
        if (!UUID.test(String(req.params.keyVersionId))) return void res.status(400).json({ error: 'invalid id' });
        try {
          res.json(await decideQuestion(db, String(req.params.keyVersionId), req.body ?? {}));
        } catch (err) {
          refused(res, err);
        }
      });

      /** The provisional key with every upheld change applied: publish it with POST /keys. */
      app.get('/keys/:keyVersionId/revision-draft', allow('SUBJECT_EXPERT'), async (req, res) => {
        if (!UUID.test(String(req.params.keyVersionId))) return void res.status(400).json({ error: 'invalid id' });
        const d = await revisionDraft(db, String(req.params.keyVersionId));
        if (!d) return void res.status(404).json({ error: 'no such key version' });
        res.json(d);
      });

      // ---------------- Re-scoring processes ----------------

      app.get('/processes', allow('SUBJECT_EXPERT', 'CONTROLLER'), async (_req, res) => {
        const ps = await db.rescoreProcess.findMany({ orderBy: { startedAt: 'desc' }, take: 20 });
        res.json(ps);
      });

      app.get('/processes/:id', allow('SUBJECT_EXPERT', 'CONTROLLER'), async (req, res) => {
        if (!UUID.test(req.params.id)) return void res.status(400).json({ error: 'invalid id' });
        const p = await db.rescoreProcess.findUnique({ where: { id: req.params.id } });
        if (!p) return void res.status(404).json({ error: 'not found' });
        res.json({ ...p, progress: await rescoreCounts(db, p) });
      });

      app.get('/processes/by-key/:keyVersionId', allow('SUBJECT_EXPERT', 'CONTROLLER'), async (req, res) => {
        if (!UUID.test(req.params.keyVersionId)) return void res.status(400).json({ error: 'invalid id' });
        const p = await db.rescoreProcess.findUnique({ where: { keyVersionId: req.params.keyVersionId } });
        if (!p) return void res.status(404).json({ error: 'not started yet' });
        res.json({ ...p, progress: await rescoreCounts(db, p) });
      });

      app.get('/normalisation/latest', allow('SUBJECT_EXPERT', 'CONTROLLER'), async (_req, res) => {
        const v = await db.normalisationVersion.findFirst({ orderBy: { version: 'desc' } });
        if (!v) return void res.status(404).json({ error: 'no normalisation yet' });
        res.json(v);
      });

      // ---------------- Candidates ----------------

      /** "Why did my marks change?" */
      app.get('/candidates/:applicantId/marks-changes', allow('CANDIDATE', 'HELPDESK', 'SUBJECT_EXPERT'), ownApplicantOnly('applicantId'), async (req, res) => {
        if (!UUID.test(req.params.applicantId)) return void res.status(400).json({ error: 'invalid id' });
        const view = await marksChanges(db, req.params.applicantId);
        if (!view) return void res.status(404).json({ error: 'no scored sheet for this candidate' });
        res.json(view);
      });

      app.get('/review/sheets', allow('SCANNING_OPERATOR', 'CONTROLLER'), async (_req, res) => {
        const sheets = await db.sheet.findMany({
          where: { status: { in: ['REVIEW', 'CORRUPT'] } },
          select: { sheetId: true, status: true, reviewReason: true, firstHubId: true, firstBatchId: true, receivedAt: true },
          orderBy: { receivedAt: 'asc' },
          take: 500,
        });
        const conflicts = await db.sheetConflict.findMany({ orderBy: { receivedAt: 'asc' }, take: 500 });
        res.json({ sheets, conflicts: conflicts.map((c) => ({ ...c, id: c.id.toString() })) });
      });

      // ---------------- Internal (simulators, scenario runner) ----------------

      app.get('/internal/roster', requireInternalToken, async (req, res) => {
        const current = await currentRosterRun(db);
        if (!current) return void res.status(404).json({ error: 'no complete roster yet' });
        const after = UUID.test(String(req.query.after ?? '')) ? String(req.query.after) : '00000000-0000-0000-0000-000000000000';
        const limit = Math.min(10_000, Math.max(1, Number(req.query.limit ?? 5000)));
        const entries = await db.rosterEntry.findMany({
          where: { runId: current.runId, applicantId: { gt: after } },
          orderBy: { applicantId: 'asc' },
          take: limit,
          select: { applicantId: true, centreId: true, shift: true },
        });
        res.json({ runId: current.runId, size: current.size, entries, next: entries.length === limit ? entries[entries.length - 1].applicantId : null });
      });

      /** Raw inputs and stored outputs of a normalisation, so it can be recomputed independently. */
      app.get('/internal/normalisation/:id/marks', requireInternalToken, async (req, res) => {
        const id = String(req.params.id);
        if (!UUID.test(id)) return void res.status(400).json({ error: 'invalid id' });
        const marks = await db.normalisedMark.findMany({
          where: { normalisationVersionId: id },
          select: { applicantId: true, shift: true, rawQuarters: true, normalisedHundredths: true },
        });
        res.json({ marks });
      });

      /** Counts for the scenario runner: sheets by status, conflicts, scores per key version. */
      app.get('/internal/scan/summary', requireInternalToken, async (_req, res) => {
        const [byStatus, conflicts, batches, perKey] = await Promise.all([
          db.sheet.groupBy({ by: ['status'], _count: true }),
          db.sheetConflict.count(),
          db.scanBatch.count(),
          db.$queryRaw<{ key_version_id: string; shift: number; version: number; scores: number }[]>`
            SELECT k.id::text AS key_version_id, k.shift, k.version, count(x.id)::int AS scores
              FROM answer_key_versions k LEFT JOIN scores x ON x.key_version_id = k.id
             GROUP BY k.id, k.shift, k.version ORDER BY k.shift, k.version`,
        ]);
        const sheets = Object.fromEntries(byStatus.map((r) => [r.status, r._count]));
        res.json({ sheets, totalSheets: byStatus.reduce((n, r) => n + r._count, 0), conflicts, batches, scoresPerKey: perKey });
      });

      /** Is this normalisation version fit to publish? (results calls this before scheduling) */
      app.get('/internal/readiness', requireInternalToken, async (req, res) => {
        const id = String(req.query.normalisationVersionId ?? '');
        if (!UUID.test(id)) return void res.status(400).json({ error: 'normalisationVersionId (uuid) is required' });
        const r = await publicationReadiness(db, id);
        if (!r) return void res.status(404).json({ error: 'no such normalisation version' });
        res.json(r);
      });

      app.get(['/internal/invariants', '/invariants'], allow('CONTROLLER'), async (req, res) => {
        const checks = await checkScoringInvariants(db, storage, { checkObjects: req.query.checkObjects === 'true' });
        res.json({ service: 'scoring', passed: checks.every((c) => c.passed), checks });
      });

      if (devRoutesEnabled()) {
        /** DEV ONLY: forget every sheet, score, key, process and normalisation (keeps the roster). */
        app.post('/dev/scoring/reset', requireInternalToken, async (_req, res) => {
          await db.$executeRawUnsafe(
            'TRUNCATE question_decisions, objections, normalised_marks, normalisation_versions, rescore_processes, scores, sheet_conflicts, sheets, manifest_items, scan_batches, answer_key_versions',
          );
          await Promise.all(Object.values(queues).map((q) => q.obliterate({ force: true })));
          res.json({ reset: true });
        });

        /** DEV ONLY fault switch: slow every re-scoring chunk down, so a worker can be killed mid-re-score. */
        app.post('/dev/scoring/faults', requireInternalToken, async (req, res) => {
          const ms = Number((req.body ?? {}).chunkDelayMs ?? 0);
          if (ms > 0) await redis.set(FAULT_CHUNK_DELAY_KEY, String(Math.min(ms, 60_000)));
          else await redis.del(FAULT_CHUNK_DELAY_KEY);
          res.json({ chunkDelayMs: ms > 0 ? Math.min(ms, 60_000) : 0 });
        });
      }
    },
  });
}
