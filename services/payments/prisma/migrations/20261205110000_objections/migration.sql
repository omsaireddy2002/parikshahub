-- Scenario 9: answer key objections, paid per question and refunded if upheld.

-- One fee per applicant per purpose per reference (objections: key version + question).
ALTER TABLE "fees" ADD COLUMN "reference" TEXT NOT NULL DEFAULT '';
DROP INDEX "fees_applicant_id_purpose_key";
CREATE UNIQUE INDEX "fees_applicant_id_purpose_reference_key" ON "fees"("applicant_id", "purpose", "reference");
CREATE INDEX "fees_purpose_reference_status_idx" ON "fees"("purpose", "reference", "status");

ALTER TABLE "refunds" ADD COLUMN "kind" TEXT NOT NULL DEFAULT 'EXTRA_CHARGE';
-- Hand-written: an upheld objection is refunded at most once (Prisma cannot express partial indexes).
CREATE UNIQUE INDEX "refunds_one_upheld_per_fee" ON "refunds"("fee_id") WHERE "kind" = 'OBJECTION_UPHELD';

CREATE TABLE "objection_decisions" (
    "key_version_id" UUID NOT NULL,
    "question" INTEGER NOT NULL,
    "decision" TEXT NOT NULL,
    "decided_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "objection_decisions_pkey" PRIMARY KEY ("key_version_id", "question")
);
