import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { generateAllocationData } from '../src/allocation/generator';
import { checkAllocationInvariants } from '../src/allocation/invariants';
import { executeRun, validateRun } from '../src/allocation/run';
import { newRun, prisma, resetAllocationTables } from './helpers';

/** Allocation runs against Postgres: all-or-nothing, one at a time, repeatable. */
describe('allocation run (database)', () => {
  beforeEach(resetAllocationTables);
  afterAll(() => prisma.$disconnect());

  const seed = (applicants: number, centres = 30) => generateAllocationData(prisma, { seed: 7, applicants, centres });
  const failedChecks = async () => (await checkAllocationInvariants(prisma)).filter((c) => !c.passed);
  const seatRows = (runId: string) => prisma.seatAllocation.count({ where: { runId } });

  it('allocates everyone, holds invariants 2 and 3, and a re-run gives the same result', async () => {
    await seed(25_000); // > one 10,000-row insert chunk
    const first = await newRun();
    expect(await executeRun(prisma, first)).toBe('completed');
    expect(await failedChecks()).toEqual([]);

    const second = await newRun();
    expect(await executeRun(prisma, second)).toBe('completed');
    const [a, b] = await Promise.all([first, second].map((id) => prisma.allocationRun.findUniqueOrThrow({ where: { id } })));
    expect(b.inputHash).toBe(a.inputHash);
    expect(b.resultHash).toBe(a.resultHash);
    expect(a.allocatedCount).toBe(25_000);
    expect([a.active, b.active]).toEqual([false, true]); // only the latest run is active
    expect(await failedChecks()).toEqual([]);

    // AllocationCompleted written to the outbox once per run.
    const events = await prisma.outboxEvent.findMany({ where: { type: 'AllocationCompleted' } });
    expect(events).toHaveLength(2);
  });

  it('a run killed half-way leaves no rows behind, and the retry produces the identical result', async () => {
    await seed(25_000);
    const reference = await newRun();
    await executeRun(prisma, reference);

    const runId = await newRun();
    await expect(
      executeRun(prisma, runId, {
        onChunkInserted: (inserted) => {
          if (inserted >= 10_000) throw new Error('worker killed');
        },
      }),
    ).rejects.toThrow('worker killed');
    expect(await seatRows(runId)).toBe(0); // all-or-nothing: the transaction rolled back
    expect((await prisma.allocationRun.findUniqueOrThrow({ where: { id: runId } })).status).toBe('RUNNING');

    expect(await executeRun(prisma, runId)).toBe('completed'); // the queue's retry
    const [ref, retried] = await Promise.all([reference, runId].map((id) => prisma.allocationRun.findUniqueOrThrow({ where: { id } })));
    expect(retried.resultHash).toBe(ref.resultHash);
    expect(retried.attempts).toBe(2);
    expect(await seatRows(runId)).toBe(25_000);
  });

  it('two runs started together execute one at a time and agree', async () => {
    await seed(5_000);
    const [r1, r2] = [await newRun(), await newRun()];
    const outcomes = await Promise.all([executeRun(prisma, r1), executeRun(prisma, r2)]);
    expect(outcomes).toEqual(['completed', 'completed']);
    const runs = await prisma.allocationRun.findMany({ where: { id: { in: [r1, r2] } } });
    expect(new Set(runs.map((r) => r.resultHash)).size).toBe(1);
    expect(runs.filter((r) => r.active)).toHaveLength(1);
  });

  it('fails loudly with a report when candidates cannot all be seated', async () => {
    await seed(5_000, 1); // one centre: at most 3,600 seats
    const runId = await newRun();
    expect(await executeRun(prisma, runId)).toBe('failed');
    const run = await prisma.allocationRun.findUniqueOrThrow({ where: { id: runId } });
    expect(run.status).toBe('FAILED');
    expect(run.active).toBe(false);
    expect((run.summary as any).report.unplacedCount).toBeGreaterThan(0);
    expect(await seatRows(runId)).toBe(0);
  });

  it('the database refuses a second seat for an applicant, a shared seat, and seat 0', async () => {
    await seed(10, 1);
    const runId = await newRun();
    await executeRun(prisma, runId);
    const row = await prisma.seatAllocation.findFirstOrThrow({ where: { runId } });
    const other = await prisma.seatAllocation.findFirstOrThrow({ where: { runId, NOT: { applicantId: row.applicantId } } });

    await expect(prisma.seatAllocation.create({ data: { ...row, seatNumber: 999 } })).rejects.toThrow(); // same applicant
    await expect(prisma.seatAllocation.create({ data: { ...other, applicantId: '00000000-0000-4000-8000-000000000001', seatNumber: row.seatNumber, centreId: row.centreId, shift: row.shift } })).rejects.toThrow(); // same seat
    await expect(prisma.seatAllocation.update({ where: { runId_applicantId: { runId, applicantId: row.applicantId } }, data: { seatNumber: 0 } })).rejects.toThrow(); // CHECK
  });

  it('pre-commit validation catches a seat number beyond the centre/shift capacity', async () => {
    await seed(10, 1);
    const runId = await newRun();
    await executeRun(prisma, runId);
    const row = await prisma.seatAllocation.findFirstOrThrow({ where: { runId } });
    await prisma.seatAllocation.update({ where: { runId_applicantId: { runId, applicantId: row.applicantId } }, data: { seatNumber: 5000 } });
    const found = await prisma.$transaction((tx) => validateRun(tx, runId));
    expect(found.map((v) => v.check)).toContain('centre/shift over capacity');
    expect((await failedChecks()).map((c) => c.name)).toContain('I2 no centre/shift has more candidates than seats');
  });

  it('the invariants endpoint notices a candidate without a seat', async () => {
    await seed(50, 2);
    const runId = await newRun();
    await executeRun(prisma, runId);
    expect(await failedChecks()).toEqual([]);
    const row = await prisma.seatAllocation.findFirstOrThrow({ where: { runId } });
    await prisma.seatAllocation.delete({ where: { runId_applicantId: { runId, applicantId: row.applicantId } } });
    expect((await failedChecks()).map((c) => c.name)).toEqual(['I3 every candidate in the run snapshot holds a seat (seats = eligible count)']);
  });
});
