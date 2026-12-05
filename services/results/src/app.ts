import type Redis from 'ioredis';
import type { Queue } from 'bullmq';
import { allow, createServiceApp, devRoutesEnabled, logger, requireInternalToken, type TracedJobData } from '@pariksha/shared';
import type { Db } from './db';
import { checkResultsInvariants } from './invariants';
import { candidateChanges, lookupFromDb, lookupFromRedis, validLookupInput, type LookupResult } from './lookup';
import { createRevision, PublishRefused, restoreRevisionRows, schedulePublication, type BuildJob } from './publish';
import { checkLookupLimits, recordFailedLookup } from './rate-limit';
import { syncReadModel, wipeReadModel } from './read-model';
import type { ScoringClient } from './scoring-client';
import type { ResultsStorage } from './storage';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function createResultsApp(opts: { db: Db; redis: Redis; storage: ResultsStorage; scoring: ScoringClient; buildQueue: Queue<TracedJobData<BuildJob>> }) {
  const { db, redis, storage } = opts;
  const deps = { scoring: opts.scoring, buildQueue: opts.buildQueue };

  const refused = (res: import('express').Response, err: unknown) => {
    if (err instanceof PublishRefused) return void res.status(err.status).json({ error: err.message, detail: err.detail });
    throw err;
  };

  return createServiceApp({
    service: 'results',
    db,
    redis,
    // One proxy hop (nginx / the load balancer) in front: req.ip is the client's address.
    trustProxy: 1,
    registerRoutes: (app) => {
      // ---------------- Candidates (result day) ----------------

      /**
       * Look up a result: { rollNumber, dateOfBirth } in the body (POST, so the
       * date of birth never appears in URLs or access logs). Served from Redis;
       * the results database is the fallback.
       */
      app.post('/results/lookup', async (req, res) => {
        const { rollNumber, dateOfBirth } = (req.body ?? {}) as { rollNumber?: unknown; dateOfBirth?: unknown };
        if (!validLookupInput(rollNumber, dateOfBirth)) return void res.status(400).json({ error: 'rollNumber (R + 9 digits) and dateOfBirth (YYYY-MM-DD) are required' });
        // Rate limits (per IP and per roll number, in Redis). Trusted internal tooling
        // (the scenario runner, the load test) sends the internal token and is exempt.
        const internal = !!process.env.INTERNAL_TOKEN && req.header('x-internal-token') === process.env.INTERNAL_TOKEN;
        if (!internal) {
          const limit = await checkLookupLimits(redis, req.ip ?? 'unknown', rollNumber);
          if (!limit.allowed) {
            res.setHeader('retry-after', String(limit.retryAfterSeconds));
            return void res.status(429).json({ error: limit.reason === 'roll' ? 'too many failed attempts for this roll number; try again later' : 'too many requests; try again shortly', retryAfterSeconds: limit.retryAfterSeconds });
          }
        }
        const forceDb = devRoutesEnabled() && req.header('x-results-source') === 'db'; // load-test comparison only
        let r: LookupResult;
        if (forceDb) r = await lookupFromDb(db, rollNumber, dateOfBirth as string);
        else {
          try {
            r = await lookupFromRedis(redis, rollNumber, dateOfBirth as string);
          } catch (err) {
            logger.warn('result read model unavailable; serving from the database', { err: (err as Error).message });
            r = await lookupFromDb(db, rollNumber, dateOfBirth as string);
          }
        }
        res.setHeader('cache-control', 'no-store');
        if (r.kind === 'not_published') return void res.status(200).json({ published: false, message: 'results are not published yet', announcedAt: r.announcedAt });
        if (r.kind === 'not_found') {
          if (!internal) await recordFailedLookup(redis, rollNumber);
          return void res.status(404).json({ error: 'no result for these details' });
        }
        res.json(r.body);
      });

      /** Every visible revision of this candidate's result, with each revision's reason. */
      app.post('/results/changes', async (req, res) => {
        const { rollNumber, dateOfBirth } = (req.body ?? {}) as { rollNumber?: unknown; dateOfBirth?: unknown };
        if (!validLookupInput(rollNumber, dateOfBirth)) return void res.status(400).json({ error: 'rollNumber and dateOfBirth are required' });
        const v = await candidateChanges(db, rollNumber, dateOfBirth as string);
        if (!v) return void res.status(404).json({ error: 'no result for these details' });
        res.json(v);
      });

      // ---------------- Publication (board admin; internal token until role logins exist) ----------------

      app.post('/publications', allow('CONTROLLER'), async (req, res) => {
        try {
          const rev = await schedulePublication(db, deps, req.body ?? {});
          res.status(202).json({ publicationId: rev.publicationId, revisionId: rev.id, revisionNo: rev.revisionNo, liveFrom: rev.liveFrom, status: rev.status });
        } catch (err) {
          refused(res, err);
        }
      });

      app.post('/publications/current/revisions', allow('CONTROLLER'), async (req, res) => {
        try {
          const rev = await createRevision(db, deps, req.body ?? {});
          res.status(202).json({ publicationId: rev.publicationId, revisionId: rev.id, revisionNo: rev.revisionNo, liveFrom: rev.liveFrom, status: rev.status });
        } catch (err) {
          refused(res, err);
        }
      });

      app.get('/publications/current', allow('CONTROLLER', 'DEPARTMENT', 'HELPDESK'), async (_req, res) => {
        const pub = await db.publication.findUnique({
          where: { exam: 'EXAM' },
          include: { revisions: { orderBy: { revisionNo: 'asc' }, select: { id: true, revisionNo: true, status: true, reason: true, liveFrom: true, normalisationVersionId: true, rowCount: true, builtAt: true, wentLiveAt: true, error: true } } },
        });
        if (!pub) return void res.status(404).json({ error: 'nothing scheduled' });
        res.json(pub);
      });

      // ---------------- Internal (scenario runner, load test, operations) ----------------

      app.get('/internal/normalisations/:id', requireInternalToken, async (req, res) => {
        const id = String(req.params.id);
        if (!UUID.test(id)) return void res.status(400).json({ error: 'invalid id' });
        const s = await db.normalisationSnapshot.findUnique({ where: { normalisationVersionId: id } });
        if (!s) return void res.status(404).json({ error: 'not received' });
        res.json(s);
      });

      /** Random published candidates with their dates of birth: test data for the load test. */
      app.get('/internal/results/sample', requireInternalToken, async (req, res) => {
        const n = Math.min(20_000, Math.max(1, Number(req.query.n ?? 1000)));
        const rev = await db.resultRevision.findFirst({ where: { status: { in: ['BUILT', 'LIVE'] } }, orderBy: { revisionNo: 'desc' } });
        if (!rev) return void res.status(404).json({ error: 'nothing built' });
        const rows = await db.$queryRaw<{ rollNumber: string; dateOfBirth: string }[]>`
          SELECT roll_number AS "rollNumber", to_char(date_of_birth, 'YYYY-MM-DD') AS "dateOfBirth"
            FROM result_rows WHERE revision_id = ${rev.id}::uuid ORDER BY random() LIMIT ${n}`;
        res.json({ revisionNo: rev.revisionNo, candidates: rows });
      });

      /** Page through a revision's rows (rank order). */
      app.get('/internal/revisions/:id/rows', requireInternalToken, async (req, res) => {
        const id = String(req.params.id);
        if (!UUID.test(id)) return void res.status(400).json({ error: 'invalid id' });
        const afterRank = Number(req.query.afterRank ?? 0);
        const limit = Math.min(10_000, Math.max(1, Number(req.query.limit ?? 5000)));
        const rows = await db.resultRow.findMany({ where: { revisionId: id, rank: { gt: afterRank } }, orderBy: { rank: 'asc' }, take: limit });
        res.json({ rows: rows.map((r) => ({ ...r, dateOfBirth: r.dateOfBirth.toISOString().slice(0, 10) })), next: rows.length === limit ? rows[rows.length - 1].rank : null });
      });

      app.post('/internal/results/rebuild-read-model', requireInternalToken, async (_req, res) => {
        const started = Date.now();
        await wipeReadModel(redis);
        const r = await syncReadModel(db, redis);
        res.json({ pointer: r.pointer, ms: Date.now() - started });
      });

      app.post('/internal/results/revisions/:id/restore', requireInternalToken, async (req, res) => {
        const id = String(req.params.id);
        if (!UUID.test(id)) return void res.status(400).json({ error: 'invalid id' });
        res.json(await restoreRevisionRows(db, storage, id));
      });

      app.get(['/internal/invariants', '/invariants'], allow('CONTROLLER'), async (_req, res) => {
        const checks = await checkResultsInvariants(db, redis);
        res.json({ service: 'results', passed: checks.every((c) => c.passed), checks });
      });

      if (devRoutesEnabled()) {
        /** DEV ONLY: forget publications, revisions, rows and the read model (keeps candidates and snapshots). */
        app.post('/dev/results/reset', requireInternalToken, async (_req, res) => {
          await db.$executeRawUnsafe('TRUNCATE result_rows, result_revisions, publications');
          await wipeReadModel(redis);
          await opts.buildQueue.obliterate({ force: true });
          res.json({ reset: true });
        });
      }
    },
  });
}
