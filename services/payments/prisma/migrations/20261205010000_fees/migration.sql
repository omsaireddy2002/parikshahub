-- CreateEnum
CREATE TYPE "FeeStatus" AS ENUM ('PENDING', 'PAID', 'FAILED', 'WAIVED');

-- CreateEnum
CREATE TYPE "OrderStatus" AS ENUM ('CREATING', 'CREATED', 'CAPTURED', 'FAILED');

-- CreateEnum
CREATE TYPE "RefundStatus" AS ENUM ('REQUESTED', 'REFUNDED');

-- CreateTable
CREATE TABLE "fees" (
    "id" UUID NOT NULL,
    "applicant_id" UUID NOT NULL,
    "purpose" TEXT NOT NULL,
    "amount_paise" INTEGER NOT NULL,
    "status" "FeeStatus" NOT NULL,
    "paid_order_id" UUID,
    "gateway_txn_id" TEXT,
    "settled_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "fees_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "gateway_orders" (
    "id" UUID NOT NULL,
    "fee_id" UUID NOT NULL,
    "gateway_order_id" TEXT,
    "amount_paise" INTEGER NOT NULL,
    "status" "OrderStatus" NOT NULL,
    "gateway_txn_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL,
    "captured_at" TIMESTAMP(3),
    "failed_at" TIMESTAMP(3),

    CONSTRAINT "gateway_orders_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "refunds" (
    "id" UUID NOT NULL,
    "fee_id" UUID NOT NULL,
    "order_id" UUID NOT NULL,
    "gateway_txn_id" TEXT NOT NULL,
    "amount_paise" INTEGER NOT NULL,
    "reason" TEXT NOT NULL,
    "status" "RefundStatus" NOT NULL,
    "gateway_refund_id" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "last_error" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL,
    "refunded_at" TIMESTAMP(3),

    CONSTRAINT "refunds_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "gateway_callbacks" (
    "id" BIGSERIAL NOT NULL,
    "received_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "signature_valid" BOOLEAN NOT NULL,
    "event_type" TEXT,
    "merchant_order_id" TEXT,
    "gateway_txn_id" TEXT,
    "raw_body" TEXT NOT NULL,
    "outcome" TEXT,

    CONSTRAINT "gateway_callbacks_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "fees_applicant_id_purpose_key" ON "fees"("applicant_id", "purpose");

-- CreateIndex
CREATE UNIQUE INDEX "gateway_orders_gateway_order_id_key" ON "gateway_orders"("gateway_order_id");

-- CreateIndex
CREATE UNIQUE INDEX "gateway_orders_gateway_txn_id_key" ON "gateway_orders"("gateway_txn_id");

-- CreateIndex
CREATE INDEX "gateway_orders_fee_id_idx" ON "gateway_orders"("fee_id");

-- CreateIndex
CREATE INDEX "gateway_orders_status_created_at_idx" ON "gateway_orders"("status", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "refunds_gateway_txn_id_key" ON "refunds"("gateway_txn_id");

-- CreateIndex
CREATE INDEX "refunds_status_created_at_idx" ON "refunds"("status", "created_at");

-- CreateIndex
CREATE INDEX "gateway_callbacks_merchant_order_id_idx" ON "gateway_callbacks"("merchant_order_id");

-- AddForeignKey
ALTER TABLE "gateway_orders" ADD CONSTRAINT "gateway_orders_fee_id_fkey" FOREIGN KEY ("fee_id") REFERENCES "fees"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "refunds" ADD CONSTRAINT "refunds_fee_id_fkey" FOREIGN KEY ("fee_id") REFERENCES "fees"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "refunds" ADD CONSTRAINT "refunds_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "gateway_orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

