-- Scenario 3: notifications about a centre change, besides result revisions.
ALTER TABLE "notifications" ADD COLUMN "kind" TEXT NOT NULL DEFAULT 'RESULT';
ALTER TABLE "notifications" ADD COLUMN "message" TEXT;
