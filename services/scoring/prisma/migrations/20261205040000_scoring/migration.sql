-- CreateEnum
CREATE TYPE "KeyStatus" AS ENUM ('PROVISIONAL', 'FINAL');

-- CreateEnum
CREATE TYPE "SheetStatus" AS ENUM ('RECEIVED', 'SCORABLE', 'REVIEW', 'CORRUPT');

-- CreateEnum
CREATE TYPE "ProcessStatus" AS ENUM ('RESCORING', 'NORMALISING', 'DONE', 'SUPERSEDED', 'FAILED');

-- CreateTable
CREATE TABLE "roster_runs" (
    "run_id" UUID NOT NULL,
    "run_completed_at" TIMESTAMP(3) NOT NULL,
    "batch_count" INTEGER NOT NULL,
    "batches_received" INTEGER NOT NULL DEFAULT 0,
    "received_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "roster_runs_pkey" PRIMARY KEY ("run_id")
);

-- CreateTable
CREATE TABLE "roster_batches" (
    "run_id" UUID NOT NULL,
    "batch_no" INTEGER NOT NULL,

    CONSTRAINT "roster_batches_pkey" PRIMARY KEY ("run_id","batch_no")
);

-- CreateTable
CREATE TABLE "roster_entries" (
    "run_id" UUID NOT NULL,
    "applicant_id" UUID NOT NULL,
    "centre_id" TEXT NOT NULL,
    "shift" INTEGER NOT NULL,
    "seat_number" INTEGER NOT NULL,

    CONSTRAINT "roster_entries_pkey" PRIMARY KEY ("run_id","applicant_id")
);

-- CreateTable
CREATE TABLE "answer_key_versions" (
    "id" UUID NOT NULL,
    "shift" INTEGER NOT NULL,
    "version" INTEGER NOT NULL,
    "status" "KeyStatus" NOT NULL,
    "answers" JSONB NOT NULL,
    "reason" TEXT NOT NULL,
    "published_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "answer_key_versions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "scan_batches" (
    "hub_id" TEXT NOT NULL,
    "batch_id" TEXT NOT NULL,
    "manifest_hash" TEXT NOT NULL,
    "sheet_count" INTEGER NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "scan_batches_pkey" PRIMARY KEY ("hub_id","batch_id")
);

-- CreateTable
CREATE TABLE "manifest_items" (
    "hub_id" TEXT NOT NULL,
    "batch_id" TEXT NOT NULL,
    "sheet_id" TEXT NOT NULL,
    "content_hash" TEXT NOT NULL,

    CONSTRAINT "manifest_items_pkey" PRIMARY KEY ("hub_id","batch_id","sheet_id")
);

-- CreateTable
CREATE TABLE "sheets" (
    "sheet_id" TEXT NOT NULL,
    "content_hash" TEXT NOT NULL,
    "image_key" TEXT NOT NULL,
    "first_hub_id" TEXT NOT NULL,
    "first_batch_id" TEXT NOT NULL,
    "status" "SheetStatus" NOT NULL,
    "omr" JSONB NOT NULL,
    "applicant_id" UUID,
    "shift" INTEGER,
    "responses" TEXT,
    "review_reason" TEXT,
    "bucket" INTEGER NOT NULL,
    "received_at" TIMESTAMP(3) NOT NULL,
    "ingested_at" TIMESTAMP(3),

    CONSTRAINT "sheets_pkey" PRIMARY KEY ("sheet_id")
);

-- CreateTable
CREATE TABLE "sheet_conflicts" (
    "id" BIGSERIAL NOT NULL,
    "sheet_id" TEXT NOT NULL,
    "stored_hash" TEXT NOT NULL,
    "new_hash" TEXT NOT NULL,
    "new_image_key" TEXT NOT NULL,
    "hub_id" TEXT NOT NULL,
    "batch_id" TEXT NOT NULL,
    "received_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "sheet_conflicts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "scores" (
    "id" BIGSERIAL NOT NULL,
    "sheet_id" TEXT NOT NULL,
    "key_version_id" UUID NOT NULL,
    "applicant_id" UUID NOT NULL,
    "shift" INTEGER NOT NULL,
    "image_key" TEXT NOT NULL,
    "quarters" INTEGER NOT NULL,
    "correct" INTEGER NOT NULL,
    "wrong" INTEGER NOT NULL,
    "blank" INTEGER NOT NULL,
    "scored_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "scores_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "rescore_processes" (
    "id" UUID NOT NULL,
    "key_version_id" UUID NOT NULL,
    "shift" INTEGER NOT NULL,
    "status" "ProcessStatus" NOT NULL,
    "chunk_count" INTEGER NOT NULL,
    "expected_at_start" INTEGER NOT NULL,
    "failed_step" TEXT,
    "failure_reason" TEXT,
    "normalisation_version_id" UUID,
    "started_at" TIMESTAMP(3) NOT NULL,
    "rescored_at" TIMESTAMP(3),
    "finished_at" TIMESTAMP(3),

    CONSTRAINT "rescore_processes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "normalisation_versions" (
    "id" UUID NOT NULL,
    "version" INTEGER NOT NULL,
    "key_version_ids" JSONB NOT NULL,
    "shift_stats" JSONB NOT NULL,
    "overall_n" INTEGER NOT NULL,
    "overall_mean" DOUBLE PRECISION NOT NULL,
    "overall_sd" DOUBLE PRECISION NOT NULL,
    "review_pending" INTEGER NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "normalisation_versions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "normalised_marks" (
    "normalisation_version_id" UUID NOT NULL,
    "applicant_id" UUID NOT NULL,
    "sheet_id" TEXT NOT NULL,
    "score_id" BIGINT NOT NULL,
    "shift" INTEGER NOT NULL,
    "raw_quarters" INTEGER NOT NULL,
    "normalised_hundredths" INTEGER NOT NULL,

    CONSTRAINT "normalised_marks_pkey" PRIMARY KEY ("normalisation_version_id","applicant_id")
);

-- CreateIndex
CREATE UNIQUE INDEX "answer_key_versions_shift_version_key" ON "answer_key_versions"("shift", "version");

-- CreateIndex
CREATE INDEX "manifest_items_sheet_id_idx" ON "manifest_items"("sheet_id");

-- CreateIndex
CREATE INDEX "sheets_shift_status_bucket_idx" ON "sheets"("shift", "status", "bucket");

-- CreateIndex
CREATE INDEX "sheets_status_received_at_idx" ON "sheets"("status", "received_at");

-- CreateIndex
CREATE INDEX "sheets_applicant_id_idx" ON "sheets"("applicant_id");

-- CreateIndex
CREATE UNIQUE INDEX "sheet_conflicts_sheet_id_new_hash_key" ON "sheet_conflicts"("sheet_id", "new_hash");

-- CreateIndex
CREATE INDEX "scores_key_version_id_idx" ON "scores"("key_version_id");

-- CreateIndex
CREATE UNIQUE INDEX "scores_sheet_id_key_version_id_key" ON "scores"("sheet_id", "key_version_id");

-- CreateIndex
CREATE UNIQUE INDEX "rescore_processes_key_version_id_key" ON "rescore_processes"("key_version_id");

-- CreateIndex
CREATE INDEX "rescore_processes_status_idx" ON "rescore_processes"("status");

-- CreateIndex
CREATE UNIQUE INDEX "normalisation_versions_version_key" ON "normalisation_versions"("version");


-- Hand-written: sanity constraints Prisma cannot express.
ALTER TABLE "sheets" ADD CONSTRAINT "sheets_bucket_range" CHECK ("bucket" BETWEEN 0 AND 1023);
ALTER TABLE "sheets" ADD CONSTRAINT "sheets_responses_length" CHECK ("responses" IS NULL OR length("responses") = 150);
ALTER TABLE "answer_key_versions" ADD CONSTRAINT "answer_key_versions_version_positive" CHECK ("version" >= 1);
