-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateEnum
CREATE TYPE "SnapshotStatus" AS ENUM ('RECEIVED', 'IMPORTED', 'FAILED');

-- CreateEnum
CREATE TYPE "RevisionStatus" AS ENUM ('BUILDING', 'BUILT', 'LIVE', 'SUPERSEDED', 'FAILED');

-- CreateTable
CREATE TABLE "outbox" (
    "id" BIGSERIAL NOT NULL,
    "event_id" UUID NOT NULL,
    "type" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "trace_id" TEXT NOT NULL,
    "envelope" JSONB NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "published_at" TIMESTAMP(3),

    CONSTRAINT "outbox_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "processed_events" (
    "consumer" TEXT NOT NULL,
    "event_id" UUID NOT NULL,
    "event_type" TEXT NOT NULL,
    "processed_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "processed_events_pkey" PRIMARY KEY ("consumer","event_id")
);

-- CreateTable
CREATE TABLE "candidates" (
    "applicant_id" UUID NOT NULL,
    "roll_number" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "date_of_birth" DATE NOT NULL,
    "registered_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "candidates_pkey" PRIMARY KEY ("applicant_id")
);

-- CreateTable
CREATE TABLE "normalisation_snapshots" (
    "normalisation_version_id" UUID NOT NULL,
    "version" INTEGER NOT NULL,
    "key_version_ids" JSONB NOT NULL,
    "bucket" TEXT NOT NULL,
    "object_key" TEXT NOT NULL,
    "sha256" TEXT NOT NULL,
    "candidates" INTEGER NOT NULL,
    "status" "SnapshotStatus" NOT NULL,
    "error" TEXT,
    "received_at" TIMESTAMP(3) NOT NULL,
    "imported_at" TIMESTAMP(3),

    CONSTRAINT "normalisation_snapshots_pkey" PRIMARY KEY ("normalisation_version_id")
);

-- CreateTable
CREATE TABLE "snapshot_marks" (
    "normalisation_version_id" UUID NOT NULL,
    "applicant_id" UUID NOT NULL,
    "shift" INTEGER NOT NULL,
    "raw_quarters" INTEGER NOT NULL,
    "normalised_hundredths" INTEGER NOT NULL,
    "wrong" INTEGER NOT NULL,
    "sheet_id" TEXT NOT NULL,

    CONSTRAINT "snapshot_marks_pkey" PRIMARY KEY ("normalisation_version_id","applicant_id")
);

-- CreateTable
CREATE TABLE "publications" (
    "id" UUID NOT NULL,
    "exam" TEXT NOT NULL DEFAULT 'EXAM',
    "announced_at" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "publications_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "result_revisions" (
    "id" UUID NOT NULL,
    "publication_id" UUID NOT NULL,
    "revision_no" INTEGER NOT NULL,
    "normalisation_version_id" UUID NOT NULL,
    "reason" TEXT NOT NULL,
    "live_from" TIMESTAMP(3) NOT NULL,
    "status" "RevisionStatus" NOT NULL,
    "readiness" JSONB NOT NULL,
    "row_count" INTEGER,
    "rows_sha256" TEXT,
    "archive_key" TEXT,
    "error" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL,
    "built_at" TIMESTAMP(3),
    "went_live_at" TIMESTAMP(3),

    CONSTRAINT "result_revisions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "result_rows" (
    "revision_id" UUID NOT NULL,
    "applicant_id" UUID NOT NULL,
    "roll_number" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "date_of_birth" DATE NOT NULL,
    "shift" INTEGER NOT NULL,
    "raw_quarters" INTEGER NOT NULL,
    "normalised_hundredths" INTEGER NOT NULL,
    "wrong" INTEGER NOT NULL,
    "rank" INTEGER NOT NULL,

    CONSTRAINT "result_rows_pkey" PRIMARY KEY ("revision_id","applicant_id")
);

-- CreateIndex
CREATE UNIQUE INDEX "outbox_event_id_key" ON "outbox"("event_id");

-- CreateIndex
CREATE INDEX "outbox_published_at_id_idx" ON "outbox"("published_at", "id");

-- CreateIndex
CREATE UNIQUE INDEX "candidates_roll_number_key" ON "candidates"("roll_number");

-- CreateIndex
CREATE UNIQUE INDEX "publications_exam_key" ON "publications"("exam");

-- CreateIndex
CREATE UNIQUE INDEX "result_revisions_publication_id_revision_no_key" ON "result_revisions"("publication_id", "revision_no");

-- CreateIndex
CREATE UNIQUE INDEX "result_rows_revision_id_roll_number_key" ON "result_rows"("revision_id", "roll_number");

-- CreateIndex
CREATE UNIQUE INDEX "result_rows_revision_id_rank_key" ON "result_rows"("revision_id", "rank");

-- AddForeignKey
ALTER TABLE "result_revisions" ADD CONSTRAINT "result_revisions_publication_id_fkey" FOREIGN KEY ("publication_id") REFERENCES "publications"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "result_rows" ADD CONSTRAINT "result_rows_revision_id_fkey" FOREIGN KEY ("revision_id") REFERENCES "result_revisions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- Hand-written: a published row is never changed in place (invariant 7).
-- Corrections are new revisions. TRUNCATE (dev reset only) is not affected.
CREATE FUNCTION result_rows_immutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'result rows are immutable: publish a new revision instead';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER result_rows_no_update_or_delete
  BEFORE UPDATE OR DELETE ON result_rows
  FOR EACH ROW EXECUTE FUNCTION result_rows_immutable();
