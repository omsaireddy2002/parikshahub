-- Scenario 3: centre cancellations as runs derived from the active run.

ALTER TABLE "centre_shifts" ADD COLUMN "cancelled_at" TIMESTAMP(3);
ALTER TABLE "centre_shifts" ADD COLUMN "cancel_reason" TEXT;

ALTER TABLE "allocation_runs" ADD COLUMN "kind" TEXT NOT NULL DEFAULT 'FULL';
ALTER TABLE "allocation_runs" ADD COLUMN "derived_from_run_id" UUID;

CREATE TABLE "centre_cancellations" (
    "id" UUID NOT NULL,
    "centre_id" TEXT NOT NULL,
    "shift" INTEGER,
    "reason" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "requested_at" TIMESTAMP(3) NOT NULL,
    "completed_at" TIMESTAMP(3),
    "previous_run_id" UUID,
    "run_id" UUID,
    "moved_count" INTEGER,
    "summary" JSONB,

    CONSTRAINT "centre_cancellations_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "seat_moves" (
    "run_id" UUID NOT NULL,
    "applicant_id" UUID NOT NULL,
    "cancellation_id" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "from_centre_id" TEXT NOT NULL,
    "from_shift" INTEGER NOT NULL,
    "from_seat" INTEGER NOT NULL,
    "to_centre_id" TEXT NOT NULL,
    "to_shift" INTEGER NOT NULL,
    "to_seat" INTEGER NOT NULL,
    "preference_rank" INTEGER,

    CONSTRAINT "seat_moves_pkey" PRIMARY KEY ("run_id", "applicant_id")
);

CREATE INDEX "seat_moves_cancellation_id_idx" ON "seat_moves"("cancellation_id");
