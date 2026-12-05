-- CreateEnum
CREATE TYPE "ApplicationStatus" AS ENUM ('SUBMITTED', 'ELIGIBLE');

-- CreateTable
CREATE TABLE "applications" (
    "id" UUID NOT NULL,
    "idempotency_key" TEXT,
    "name" TEXT NOT NULL,
    "date_of_birth" DATE NOT NULL,
    "photo_key" TEXT NOT NULL,
    "district_prefs" TEXT[],
    "needs_ground_floor" BOOLEAN NOT NULL DEFAULT false,
    "needs_scribe" BOOLEAN NOT NULL DEFAULT false,
    "fee_waiver" BOOLEAN NOT NULL DEFAULT false,
    "applied_at" TIMESTAMP(3) NOT NULL,
    "status" "ApplicationStatus" NOT NULL DEFAULT 'SUBMITTED',
    "fee_status" TEXT,
    "fee_settled_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "applications_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "applications_idempotency_key_key" ON "applications"("idempotency_key");

-- CreateIndex
CREATE INDEX "applications_status_applied_at_idx" ON "applications"("status", "applied_at");

