import {
  EVENT_TYPES,
  createEvent,
  now,
  writeOutbox,
  type ApplicationSubmittedV1,
  type CandidatesRegisteredV1,
  type EventEnvelope,
  type FeeSettledV1,
} from '@pariksha/shared';
import { Prisma } from '../generated/prisma';
import type { Db, Tx } from './db';

/** The 30 districts of the (fictional) state, D01..D30. */
export const DISTRICTS = Array.from({ length: 30 }, (_, i) => `D${String(i + 1).padStart(2, '0')}`);

export interface ApplicationInput {
  name: string;
  dateOfBirth: string; // YYYY-MM-DD
  photoKey: string;
  districtPrefs: string[];
  accessibility: { groundFloor: boolean; scribe: boolean };
  feeWaiver: boolean;
}

/** Validate a submit request. Returns the clean input, or a list of problems. */
export function validateApplication(body: unknown): { ok: true; value: ApplicationInput } | { ok: false; errors: string[] } {
  const b = (body ?? {}) as Record<string, unknown>;
  const errors: string[] = [];

  const name = typeof b.name === 'string' ? b.name.trim() : '';
  if (name.length < 1 || name.length > 100) errors.push('name: 1 to 100 characters');

  const dob = typeof b.dateOfBirth === 'string' ? b.dateOfBirth : '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dob) || Number.isNaN(Date.parse(`${dob}T00:00:00Z`))) {
    errors.push('dateOfBirth: YYYY-MM-DD');
  }

  const photoKey = typeof b.photoKey === 'string' ? b.photoKey : '';
  if (!/^[A-Za-z0-9/_.-]{1,200}$/.test(photoKey)) errors.push('photoKey: object storage key');

  const prefs = Array.isArray(b.districtPrefs) ? b.districtPrefs : [];
  if (prefs.length !== 3 || new Set(prefs).size !== 3 || !prefs.every((p) => DISTRICTS.includes(p as string))) {
    errors.push(`districtPrefs: exactly 3 distinct codes from ${DISTRICTS[0]}..${DISTRICTS[DISTRICTS.length - 1]}`);
  }

  const acc = (b.accessibility ?? {}) as Record<string, unknown>;
  const feeWaiver = b.feeWaiver === true;

  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: {
      name,
      dateOfBirth: dob,
      photoKey,
      districtPrefs: prefs as string[],
      accessibility: { groundFloor: acc.groundFloor === true, scribe: acc.scribe === true },
      feeWaiver,
    },
  };
}

/**
 * Store the application and announce it in ONE transaction (outbox), so an
 * application can never exist without payments hearing about it, and payments
 * can never hear about an application that was rolled back.
 *
 * If the same idempotency key is submitted again (client retry), the existing
 * application is returned instead of creating a second one.
 */
export async function submitApplication(db: Db, input: ApplicationInput, idempotencyKey?: string) {
  if (idempotencyKey) {
    const existing = await db.application.findUnique({ where: { idempotencyKey } });
    if (existing) return { application: existing, created: false };
  }
  try {
    const application = await db.$transaction(async (tx) => {
      const app = await tx.application.create({
        data: {
          idempotencyKey,
          name: input.name,
          dateOfBirth: new Date(`${input.dateOfBirth}T00:00:00Z`),
          photoKey: input.photoKey,
          districtPrefs: input.districtPrefs,
          needsGroundFloor: input.accessibility.groundFloor,
          needsScribe: input.accessibility.scribe,
          feeWaiver: input.feeWaiver,
          appliedAt: now(),
        },
      });
      const payload: ApplicationSubmittedV1 = {
        applicationId: app.id,
        feeWaiver: app.feeWaiver,
        submittedAt: app.appliedAt.toISOString(),
      };
      await writeOutbox(tx, createEvent({ type: EVENT_TYPES.ApplicationSubmitted, version: 1, producer: 'allocation', payload }));
      const registered: CandidatesRegisteredV1 = {
        candidates: [{ applicantId: app.id, rollNumber: app.rollNumber, name: app.name, dateOfBirth: input.dateOfBirth }],
      };
      await writeOutbox(tx, createEvent({ type: EVENT_TYPES.CandidatesRegistered, version: 1, producer: 'allocation', payload: registered }));
      return app;
    });
    return { application, created: true };
  } catch (err) {
    // Two concurrent submits with the same key: the loser returns the winner's application.
    if (idempotencyKey && err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      const existing = await db.application.findUniqueOrThrow({ where: { idempotencyKey } });
      return { application: existing, created: false };
    }
    throw err;
  }
}

/**
 * FeeSettled consumer: the fee is paid or waived, so the application becomes
 * eligible for allocation. The conditional update makes a duplicate or late
 * event a no-op (the idempotent consumer already filters exact duplicates).
 */
export async function onFeeSettled(event: EventEnvelope, tx: Tx): Promise<void> {
  if (event.version !== 1) throw new Error(`unsupported FeeSettled version ${event.version}`);
  const p = event.payload as FeeSettledV1;
  await tx.application.updateMany({
    where: { id: p.applicantId, status: 'SUBMITTED' },
    data: { status: 'ELIGIBLE', feeStatus: p.status, feeSettledAt: new Date(p.settledAt) },
  });
}

/** What the applicant (and the helpdesk) sees about an application. */
export function publicView(app: Prisma.ApplicationGetPayload<object>) {
  return {
    id: app.id,
    name: app.name,
    dateOfBirth: app.dateOfBirth.toISOString().slice(0, 10),
    photoKey: app.photoKey,
    districtPrefs: app.districtPrefs,
    accessibility: { groundFloor: app.needsGroundFloor, scribe: app.needsScribe },
    feeWaiver: app.feeWaiver,
    appliedAt: app.appliedAt.toISOString(),
    status: app.status,
    feeStatus: app.feeStatus,
    feeSettledAt: app.feeSettledAt?.toISOString() ?? null,
    rollNumber: app.rollNumber,
  };
}
