import type Redis from 'ioredis';
import { allow, createServiceApp, devRoutesEnabled, ownApplicantOnly, requireInternalToken, userOf } from '@pariksha/shared';
import { CancellationRefused, rederive, requestCancellation } from './allocation/cancel';
import { generateAllocationData } from './allocation/generator';
import { checkAllocationInvariants } from './allocation/invariants';
import { createRunsQueue, requestRun } from './allocation/queue';
import { checkAdmitCardInvariants } from './admit-cards/invariants';
import { registerAdmitCardRoutes, type AdmitCardDeps } from './admit-cards/routes';
import { publicView, submitApplication, validateApplication } from './applications';
import type { Db } from './db';
import type { AllocationRun } from '../generated/prisma';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function createAllocationApp(opts: { db: Db; redis: Redis; cards: AdmitCardDeps }) {
  const { db } = opts;
  const runsQueue = createRunsQueue(opts.redis);
  return createServiceApp({
    service: 'allocation',
    db,
    redis: opts.redis,
    registerRoutes: (app) => {
      /** Submit an application. Send Idempotency-Key to make retries safe. */
      app.post('/applications', async (req, res) => {
        const parsed = validateApplication(req.body);
        if (!parsed.ok) {
          res.status(400).json({ error: 'invalid application', details: parsed.errors });
          return;
        }
        const key = req.header('idempotency-key') || undefined;
        // 'gen-' keys belong to generated demo data (see allocation/generator.ts).
        if (key && (key.length > 200 || key.startsWith('gen-'))) {
          res.status(400).json({ error: 'Idempotency-Key must be at most 200 characters and not start with gen-' });
          return;
        }
        // The photo must already be in object storage (uploaded first), so an admit card can always be rendered.
        if (!(await opts.cards.storage.photoExists(parsed.value.photoKey))) {
          res.status(400).json({ error: 'invalid application', details: ['photoKey: no such photo in the photos bucket'] });
          return;
        }
        const { application, created } = await submitApplication(db, parsed.value, key);
        res.status(created ? 201 : 200).json(publicView(application));
      });

      /** HELPDESK and CONTROLLER: find a candidate by roll number (helpdesk calls). */
      app.get('/applications', allow('HELPDESK', 'CONTROLLER'), async (req, res) => {
        const roll = String(req.query.rollNumber ?? '');
        if (!/^R\d{9}$/.test(roll)) return void res.status(400).json({ error: 'rollNumber (R + 9 digits) is required' });
        const application = await db.application.findUnique({ where: { rollNumber: roll } });
        if (!application) return void res.status(404).json({ error: 'not found' });
        res.json(staffView(publicView(application)));
      });

      app.get('/applications/:id', allow('CANDIDATE', 'HELPDESK', 'CONTROLLER'), ownApplicantOnly('id'), async (req, res) => {
        if (!UUID.test(req.params.id)) {
          res.status(400).json({ error: 'invalid id' });
          return;
        }
        const application = await db.application.findUnique({ where: { id: req.params.id } });
        if (!application) {
          res.status(404).json({ error: 'not found' });
          return;
        }
        const view = publicView(application);
        res.json(userOf(req)?.role === 'HELPDESK' ? staffView(view) : view);
      });

      // ---------------- Seat allocation ----------------

      /** The applicant's seat in the ACTIVE allocation run. */
      app.get('/applications/:id/allocation', allow('CANDIDATE', 'HELPDESK', 'CONTROLLER'), ownApplicantOnly('id'), async (req, res) => {
        if (!UUID.test(req.params.id)) {
          res.status(400).json({ error: 'invalid id' });
          return;
        }
        const active = await db.allocationRun.findFirst({ where: { active: true } });
        const seat = active
          ? await db.seatAllocation.findUnique({
              where: { runId_applicantId: { runId: active.id, applicantId: req.params.id } },
              include: { centreShift: { include: { centre: true } } },
            })
          : null;
        if (!active || !seat) {
          res.status(404).json({ error: 'no seat allocated yet', activeRunId: active?.id ?? null });
          return;
        }
        res.json({
          applicantId: seat.applicantId,
          runId: seat.runId,
          centreId: seat.centreId,
          centreName: seat.centreShift.centre.name,
          districtCode: seat.districtCode,
          shift: seat.shift,
          seatNumber: seat.seatNumber,
          groundFloor: seat.seatNumber <= seat.centreShift.groundFloorSeats,
          scribe: seat.needsScribe,
          preferenceRank: seat.preferenceRank,
          outsidePreference: seat.preferenceRank === null,
        });
      });

      /** Start an allocation run. It executes in the allocation worker; poll GET /allocation/runs/:id. */
      app.post('/allocation/runs', allow('CONTROLLER'), async (_req, res) => {
        const inProgress = await db.allocationRun.findFirst({ where: { status: { in: ['QUEUED', 'RUNNING'] } } });
        if (inProgress) {
          res.status(409).json({ error: 'an allocation run is already in progress', runId: inProgress.id });
          return;
        }
        const run = await requestRun(db, runsQueue);
        res.status(202).json(runView(run));
      });

      app.get('/allocation/runs', allow('CONTROLLER'), async (_req, res) => {
        const runs = await db.allocationRun.findMany({ orderBy: { requestedAt: 'desc' }, take: 20 });
        res.json(runs.map(runView));
      });

      app.get('/allocation/runs/:id', allow('CONTROLLER'), async (req, res) => {
        if (!UUID.test(req.params.id)) {
          res.status(400).json({ error: 'invalid id' });
          return;
        }
        const run = await db.allocationRun.findUnique({ where: { id: req.params.id } });
        if (!run) {
          res.status(404).json({ error: 'not found' });
          return;
        }
        res.json(runView(run));
      });

      // ---------------- Centre cancellations (Scenario 3) ----------------

      /** Cancel a centre (every shift, or { shift }) with a reason. Applied by the allocation worker. */
      app.post('/allocation/cancellations', allow('CONTROLLER'), async (req, res) => {
        try {
          const c = await requestCancellation(db, runsQueue, req.body ?? {});
          res.status(202).json(c);
        } catch (err) {
          if (err instanceof CancellationRefused) return void res.status(err.status).json({ error: err.message });
          throw err;
        }
      });

      app.get('/allocation/cancellations', allow('CONTROLLER'), async (_req, res) => {
        res.json(await db.centreCancellation.findMany({ orderBy: { requestedAt: 'desc' }, take: 50 }));
      });

      app.get('/allocation/cancellations/:id', allow('CONTROLLER'), async (req, res) => {
        if (!UUID.test(req.params.id)) return void res.status(400).json({ error: 'invalid id' });
        const c = await db.centreCancellation.findUnique({ where: { id: req.params.id } });
        if (!c) return void res.status(404).json({ error: 'not found' });
        res.json(c);
      });

      /** Who moved where, in pages (keyset on applicant id). */
      app.get('/allocation/cancellations/:id/moves', allow('CONTROLLER'), async (req, res) => {
        if (!UUID.test(req.params.id)) return void res.status(400).json({ error: 'invalid id' });
        const after = UUID.test(String(req.query.after ?? '')) ? String(req.query.after) : '00000000-0000-0000-0000-000000000000';
        const limit = Math.min(5000, Math.max(1, Number(req.query.limit ?? 1000)));
        const moves = await db.seatMove.findMany({ where: { cancellationId: String(req.params.id), applicantId: { gt: after } }, orderBy: { applicantId: 'asc' }, take: limit });
        res.json({ moves, next: moves.length === limit ? moves[moves.length - 1].applicantId : null });
      });

      /** Re-derive a cancellation from the same previous run and compare with what was stored. */
      app.post('/internal/allocation/cancellations/:id/rederive', requireInternalToken, async (req, res) => {
        if (!UUID.test(String(req.params.id))) return void res.status(400).json({ error: 'invalid id' });
        const r = await rederive(db, String(req.params.id));
        if (!r) return void res.status(404).json({ error: 'no completed cancellation with this id' });
        res.json(r);
      });

      /** Candidates per centre in the active run (to choose a centre to cancel). */
      app.get('/allocation/centres/load', allow('CONTROLLER'), async (_req, res) => {
        const active = await db.allocationRun.findFirst({ where: { active: true } });
        if (!active) return void res.status(404).json({ error: 'no active allocation run' });
        const rows = await db.$queryRaw<{ centre_id: string; district_code: string; candidates: number }[]>`
          SELECT centre_id, min(district_code) AS district_code, count(*)::int AS candidates
            FROM seat_allocations WHERE run_id = ${active.id}::uuid GROUP BY centre_id ORDER BY candidates DESC, centre_id`;
        res.json({ runId: active.id, centres: rows.map((r) => ({ centreId: r.centre_id, districtCode: r.district_code, candidates: r.candidates })) });
      });

      /** Every seat of a run, in pages (keyset on applicant id): lets a tester compare two runs. */
      app.get('/internal/allocation/runs/:id/seats', requireInternalToken, async (req, res) => {
        if (!UUID.test(String(req.params.id))) return void res.status(400).json({ error: 'invalid id' });
        const after = UUID.test(String(req.query.after ?? '')) ? String(req.query.after) : '00000000-0000-0000-0000-000000000000';
        const limit = Math.min(20000, Math.max(1, Number(req.query.limit ?? 10000)));
        const seats = await db.seatAllocation.findMany({
          where: { runId: String(req.params.id), applicantId: { gt: after } },
          orderBy: { applicantId: 'asc' },
          take: limit,
          select: { applicantId: true, centreId: true, shift: true, seatNumber: true },
        });
        res.json({ seats, next: seats.length === limit ? seats[seats.length - 1].applicantId : null });
      });

      registerAdmitCardRoutes(app, db, opts.redis, opts.cards);

      /** Invariants 2, 3 and 8. ?checkObjects=true also HEADs every generated card's PDF in object storage. */
      /** Invariant checks for the System health page (CONTROLLER) and the scenario runner (internal token). */
      app.get(['/internal/invariants', '/invariants'], allow('CONTROLLER'), async (req, res) => {
        const [allocation, cards] = await Promise.all([
          checkAllocationInvariants(db),
          checkAdmitCardInvariants(db, opts.cards.storage, { checkObjects: req.query.checkObjects === 'true' }),
        ]);
        const checks = [...allocation, ...cards];
        res.json({ service: 'allocation', passed: checks.every((c) => c.passed), checks });
      });

      if (devRoutesEnabled()) {
        /** DEMO/SCALE DATA ONLY: bulk-creates centres and ELIGIBLE applicants, bypassing payments. */
        app.post('/dev/allocation/seed', requireInternalToken, async (req, res) => {
          const b = (req.body ?? {}) as { seed?: number; applicants?: number; centres?: number; reset?: boolean };
          const seed = Number.isInteger(b.seed) ? b.seed! : 1;
          const applicants = Number.isInteger(b.applicants) ? b.applicants! : 20_000;
          const centres = Number.isInteger(b.centres) ? b.centres! : 450;
          if (applicants < 0 || applicants > 2_000_000 || centres < 1 || centres > 999) {
            res.status(400).json({ error: 'applicants 0..2000000, centres 1..999' });
            return;
          }
          res.json(await generateAllocationData(db, { seed, applicants, centres, reset: b.reset === true, redis: opts.redis }));
        });
      }
    },
  });
}

function runView(run: AllocationRun) {
  return {
    runId: run.id,
    status: run.status,
    active: run.active,
    attempts: run.attempts,
    requestedAt: run.requestedAt.toISOString(),
    startedAt: run.startedAt?.toISOString() ?? null,
    completedAt: run.completedAt?.toISOString() ?? null,
    snapshotAt: run.snapshotAt?.toISOString() ?? null,
    inputHash: run.inputHash,
    resultHash: run.resultHash,
    eligibleCount: run.eligibleCount,
    allocatedCount: run.allocatedCount,
    outsidePreferenceCount: run.outsidePreferenceCount,
    accessibilityCount: run.accessibilityCount,
    kind: run.kind,
    derivedFromRunId: run.derivedFromRunId,
    summary: run.summary,
  };
}

/** What the helpdesk may see: status and details, never the photo (invariant 10). */
function staffView<T extends { photoKey?: string }>(view: T): Omit<T, 'photoKey'> {
  const { photoKey: _hidden, ...rest } = view;
  return rest;
}
