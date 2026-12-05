-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateEnum
CREATE TYPE "Channel" AS ENUM ('SMS', 'WHATSAPP');

-- CreateEnum
CREATE TYPE "NotificationStatus" AS ENUM ('QUEUED', 'SENT', 'DELIVERED', 'PRESUMED_DROPPED', 'FAILED');

-- CreateEnum
CREATE TYPE "DeliveryStatus" AS ENUM ('PENDING', 'DELIVERED', 'FAILED');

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
CREATE TABLE "revision_notices" (
    "revision_id" UUID NOT NULL,
    "revision_no" INTEGER NOT NULL,
    "publication_id" UUID NOT NULL,
    "candidates" INTEGER NOT NULL,
    "sms_share" DOUBLE PRECISION NOT NULL,
    "live_from" TIMESTAMP(3) NOT NULL,
    "imported_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "revision_notices_pkey" PRIMARY KEY ("revision_id")
);

-- CreateTable
CREATE TABLE "notifications" (
    "id" UUID NOT NULL,
    "candidate_id" UUID NOT NULL,
    "roll_number" TEXT NOT NULL,
    "revision_id" UUID NOT NULL,
    "revision_no" INTEGER NOT NULL,
    "channel" "Channel" NOT NULL,
    "purpose" TEXT NOT NULL,
    "status" "NotificationStatus" NOT NULL,
    "vendor_message_id" TEXT,
    "queued_at" TIMESTAMP(3) NOT NULL,
    "sent_at" TIMESTAMP(3),
    "delivered_at" TIMESTAMP(3),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "last_error" TEXT,

    CONSTRAINT "notifications_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "departments" (
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "endpoint_url" TEXT NOT NULL,
    "secret" TEXT NOT NULL,

    CONSTRAINT "departments_pkey" PRIMARY KEY ("code")
);

-- CreateTable
CREATE TABLE "department_deliveries" (
    "id" UUID NOT NULL,
    "department_code" TEXT NOT NULL,
    "revision_id" UUID NOT NULL,
    "revision_no" INTEGER NOT NULL,
    "payload" JSONB NOT NULL,
    "status" "DeliveryStatus" NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "next_attempt_at" TIMESTAMP(3) NOT NULL,
    "last_error" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL,
    "delivered_at" TIMESTAMP(3),

    CONSTRAINT "department_deliveries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "alerts" (
    "id" BIGSERIAL NOT NULL,
    "alert_type" TEXT NOT NULL,
    "severity" TEXT NOT NULL,
    "audience" TEXT NOT NULL,
    "message" TEXT NOT NULL,
    "details" JSONB NOT NULL,
    "trace_id" TEXT,
    "raised_at" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "alerts_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "outbox_event_id_key" ON "outbox"("event_id");

-- CreateIndex
CREATE INDEX "outbox_published_at_id_idx" ON "outbox"("published_at", "id");

-- CreateIndex
CREATE INDEX "notifications_status_channel_sent_at_idx" ON "notifications"("status", "channel", "sent_at");

-- CreateIndex
CREATE INDEX "notifications_revision_id_candidate_id_idx" ON "notifications"("revision_id", "candidate_id");

-- CreateIndex
CREATE UNIQUE INDEX "notifications_candidate_id_revision_id_channel_key" ON "notifications"("candidate_id", "revision_id", "channel");

-- CreateIndex
CREATE INDEX "department_deliveries_status_department_code_revision_no_idx" ON "department_deliveries"("status", "department_code", "revision_no");

-- CreateIndex
CREATE UNIQUE INDEX "department_deliveries_department_code_revision_id_key" ON "department_deliveries"("department_code", "revision_id");

-- CreateIndex
CREATE INDEX "alerts_audience_created_at_idx" ON "alerts"("audience", "created_at");

