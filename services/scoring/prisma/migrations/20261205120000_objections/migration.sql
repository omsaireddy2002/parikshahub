-- Scenario 9: answer key objections and the subject expert's decisions.
ALTER TABLE "answer_key_versions" ADD COLUMN "objections_close_at" TIMESTAMP(3);

CREATE TABLE "objections" (
    "id" UUID NOT NULL,
    "applicant_id" UUID NOT NULL,
    "key_version_id" UUID NOT NULL,
    "shift" INTEGER NOT NULL,
    "question" INTEGER NOT NULL,
    "filed_at" TIMESTAMP(3) NOT NULL,
    "paid_at" TIMESTAMP(3),
    "decision" TEXT,

    CONSTRAINT "objections_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "objections_applicant_id_key_version_id_question_key" ON "objections"("applicant_id", "key_version_id", "question");
CREATE INDEX "objections_key_version_id_question_idx" ON "objections"("key_version_id", "question");

CREATE TABLE "question_decisions" (
    "key_version_id" UUID NOT NULL,
    "question" INTEGER NOT NULL,
    "decision" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "change" JSONB,
    "decided_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "question_decisions_pkey" PRIMARY KEY ("key_version_id", "question")
);
