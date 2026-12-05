-- CreateEnum
CREATE TYPE "AdmitCardStatus" AS ENUM ('PENDING', 'GENERATED', 'SUPERSEDED', 'WITHDRAWN');

-- CreateTable
CREATE TABLE "admit_cards" (
    "id" UUID NOT NULL,
    "applicant_id" UUID NOT NULL,
    "run_id" UUID NOT NULL,
    "version" INTEGER NOT NULL,
    "status" "AdmitCardStatus" NOT NULL,
    "batch_id" TEXT,
    "chunk_no" INTEGER,
    "printed_name" TEXT NOT NULL,
    "centre_id" TEXT NOT NULL,
    "centre_name" TEXT NOT NULL,
    "district_code" TEXT NOT NULL,
    "shift" INTEGER NOT NULL,
    "seat_number" INTEGER NOT NULL,
    "scribe" BOOLEAN NOT NULL,
    "photo_key" TEXT NOT NULL,
    "object_key" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL,
    "generated_at" TIMESTAMP(3),
    "ended_at" TIMESTAMP(3),
    "end_reason" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "last_error" TEXT,

    CONSTRAINT "admit_cards_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "admit_card_batches" (
    "id" TEXT NOT NULL,
    "run_id" UUID NOT NULL,
    "total" INTEGER NOT NULL,
    "chunk_size" INTEGER NOT NULL,
    "chunk_count" INTEGER NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "admit_card_batches_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "photo_changes" (
    "id" BIGSERIAL NOT NULL,
    "applicant_id" UUID NOT NULL,
    "old_photo_key" TEXT NOT NULL,
    "new_photo_key" TEXT NOT NULL,
    "old_card_id" UUID,
    "new_card_id" UUID,
    "changed_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "photo_changes_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "admit_cards_batch_id_chunk_no_status_idx" ON "admit_cards"("batch_id", "chunk_no", "status");

-- CreateIndex
CREATE INDEX "admit_cards_status_created_at_idx" ON "admit_cards"("status", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "admit_cards_applicant_id_version_key" ON "admit_cards"("applicant_id", "version");

-- CreateIndex
CREATE INDEX "photo_changes_applicant_id_idx" ON "photo_changes"("applicant_id");


-- Hand-written: at most one CURRENT card per candidate (Prisma cannot express partial indexes).
-- A second PENDING or GENERATED card for the same candidate is impossible, whatever the code does.
CREATE UNIQUE INDEX "admit_cards_one_current_per_applicant" ON "admit_cards" ("applicant_id")
  WHERE "status" IN ('PENDING', 'GENERATED');

ALTER TABLE "admit_cards" ADD CONSTRAINT "admit_cards_version_positive" CHECK ("version" >= 1);
