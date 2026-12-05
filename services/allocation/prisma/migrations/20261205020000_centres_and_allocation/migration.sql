-- CreateEnum
CREATE TYPE "AllocationRunStatus" AS ENUM ('QUEUED', 'RUNNING', 'COMPLETED', 'FAILED');

-- AlterTable
ALTER TABLE "applications" ADD COLUMN     "source" TEXT NOT NULL DEFAULT 'API';

-- CreateTable
CREATE TABLE "districts" (
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,

    CONSTRAINT "districts_pkey" PRIMARY KEY ("code")
);

-- CreateTable
CREATE TABLE "centres" (
    "id" TEXT NOT NULL,
    "district_code" TEXT NOT NULL,
    "name" TEXT NOT NULL,

    CONSTRAINT "centres_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "centre_shifts" (
    "centre_id" TEXT NOT NULL,
    "shift" INTEGER NOT NULL,
    "seats" INTEGER NOT NULL,
    "ground_floor_seats" INTEGER NOT NULL,
    "scribe_slots" INTEGER NOT NULL,

    CONSTRAINT "centre_shifts_pkey" PRIMARY KEY ("centre_id","shift")
);

-- CreateTable
CREATE TABLE "allocation_runs" (
    "id" UUID NOT NULL,
    "status" "AllocationRunStatus" NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT false,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "requested_at" TIMESTAMP(3) NOT NULL,
    "started_at" TIMESTAMP(3),
    "completed_at" TIMESTAMP(3),
    "snapshot_at" TIMESTAMP(3),
    "input_hash" TEXT,
    "result_hash" TEXT,
    "eligible_count" INTEGER,
    "allocated_count" INTEGER,
    "outside_preference_count" INTEGER,
    "accessibility_count" INTEGER,
    "summary" JSONB,

    CONSTRAINT "allocation_runs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "seat_allocations" (
    "run_id" UUID NOT NULL,
    "applicant_id" UUID NOT NULL,
    "centre_id" TEXT NOT NULL,
    "shift" INTEGER NOT NULL,
    "seat_number" INTEGER NOT NULL,
    "district_code" TEXT NOT NULL,
    "preference_rank" INTEGER,
    "needs_ground_floor" BOOLEAN NOT NULL,
    "needs_scribe" BOOLEAN NOT NULL,

    CONSTRAINT "seat_allocations_pkey" PRIMARY KEY ("run_id","applicant_id")
);

-- CreateIndex
CREATE INDEX "centres_district_code_idx" ON "centres"("district_code");

-- CreateIndex
CREATE INDEX "seat_allocations_applicant_id_idx" ON "seat_allocations"("applicant_id");

-- CreateIndex
CREATE UNIQUE INDEX "seat_allocations_run_id_centre_id_shift_seat_number_key" ON "seat_allocations"("run_id", "centre_id", "shift", "seat_number");

-- AddForeignKey
ALTER TABLE "centres" ADD CONSTRAINT "centres_district_code_fkey" FOREIGN KEY ("district_code") REFERENCES "districts"("code") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "centre_shifts" ADD CONSTRAINT "centre_shifts_centre_id_fkey" FOREIGN KEY ("centre_id") REFERENCES "centres"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "seat_allocations" ADD CONSTRAINT "seat_allocations_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "allocation_runs"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "seat_allocations" ADD CONSTRAINT "seat_allocations_centre_id_shift_fkey" FOREIGN KEY ("centre_id", "shift") REFERENCES "centre_shifts"("centre_id", "shift") ON DELETE RESTRICT ON UPDATE CASCADE;


-- Hand-written (Prisma cannot express these):

-- At most one ACTIVE allocation run.
CREATE UNIQUE INDEX "allocation_runs_one_active" ON "allocation_runs" ((true)) WHERE "active";

-- Seat numbers start at 1. The upper bound (the centre/shift capacity) lives in
-- another table, which a CHECK cannot reference; it is verified in the same
-- transaction that writes the run, before commit.
ALTER TABLE "seat_allocations" ADD CONSTRAINT "seat_allocations_seat_number_positive" CHECK ("seat_number" >= 1);

-- Capacities must make sense.
ALTER TABLE "centre_shifts" ADD CONSTRAINT "centre_shifts_capacity_valid"
  CHECK ("seats" > 0 AND "ground_floor_seats" BETWEEN 0 AND "seats" AND "scribe_slots" BETWEEN 0 AND "ground_floor_seats");
