-- Multi-invoice portal payments: one client-portal Stripe Checkout that pays
-- several of a client's invoices with a single charge.
--
-- Payment's unique key gains invoiceId. A multi-invoice charge records one
-- Payment row per invoice, all carrying the same PaymentIntent id, which the
-- old (organizationId, transactionId) key forbade. Single-invoice paths still
-- can't double-record: each of them writes one invoice's row per
-- PaymentIntent, so the inline path and the payment_intent.succeeded backstop
-- still collide on (organizationId, transactionId, invoiceId).
--
-- The new key only relaxes the old one, so building it can't fail on existing
-- rows. It is built before the old one is dropped, so the table is never
-- without a uniqueness guarantee inside this migration.

-- CreateEnum
CREATE TYPE "MultiInvoicePaymentStatus" AS ENUM ('PENDING', 'PROCESSING', 'PAID', 'FAILED', 'EXPIRED');

-- CreateIndex
CREATE UNIQUE INDEX "Payment_organizationId_transactionId_invoiceId_key" ON "Payment"("organizationId", "transactionId", "invoiceId");

-- DropIndex
DROP INDEX "Payment_organizationId_transactionId_key";

-- AlterTable
ALTER TABLE "Payment" ADD COLUMN     "multiInvoicePaymentId" TEXT;

-- CreateTable
CREATE TABLE "MultiInvoicePayment" (
    "id" TEXT NOT NULL,
    "status" "MultiInvoicePaymentStatus" NOT NULL DEFAULT 'PENDING',
    "stripeSessionId" TEXT,
    "paymentIntentId" TEXT,
    "currencyCode" TEXT NOT NULL,
    "paymentMethod" TEXT NOT NULL DEFAULT 'card',
    "baseAmount" DECIMAL(20,2) NOT NULL,
    "surchargeAmount" DECIMAL(20,2) NOT NULL DEFAULT 0,
    "totalAmount" DECIMAL(20,2) NOT NULL,
    "paidAt" TIMESTAMP(3),
    "clientId" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MultiInvoicePayment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MultiInvoicePaymentAllocation" (
    "id" TEXT NOT NULL,
    "multiInvoicePaymentId" TEXT NOT NULL,
    "invoiceId" TEXT NOT NULL,
    "amount" DECIMAL(20,2) NOT NULL,
    "surchargeAmount" DECIMAL(20,2) NOT NULL DEFAULT 0,
    "earlyPayDiscount" DECIMAL(20,2) NOT NULL DEFAULT 0,

    CONSTRAINT "MultiInvoicePaymentAllocation_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "MultiInvoicePayment_stripeSessionId_key" ON "MultiInvoicePayment"("stripeSessionId");

-- CreateIndex
CREATE INDEX "MultiInvoicePayment_organizationId_clientId_status_idx" ON "MultiInvoicePayment"("organizationId", "clientId", "status");

-- CreateIndex
CREATE INDEX "MultiInvoicePaymentAllocation_invoiceId_idx" ON "MultiInvoicePaymentAllocation"("invoiceId");

-- CreateIndex
CREATE UNIQUE INDEX "MultiInvoicePaymentAllocation_multiInvoicePaymentId_invoice_key" ON "MultiInvoicePaymentAllocation"("multiInvoicePaymentId", "invoiceId");

-- CreateIndex
CREATE INDEX "Payment_multiInvoicePaymentId_idx" ON "Payment"("multiInvoicePaymentId");

-- AddForeignKey
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_multiInvoicePaymentId_fkey" FOREIGN KEY ("multiInvoicePaymentId") REFERENCES "MultiInvoicePayment"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MultiInvoicePayment" ADD CONSTRAINT "MultiInvoicePayment_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "Client"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MultiInvoicePayment" ADD CONSTRAINT "MultiInvoicePayment_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MultiInvoicePaymentAllocation" ADD CONSTRAINT "MultiInvoicePaymentAllocation_multiInvoicePaymentId_fkey" FOREIGN KEY ("multiInvoicePaymentId") REFERENCES "MultiInvoicePayment"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MultiInvoicePaymentAllocation" ADD CONSTRAINT "MultiInvoicePaymentAllocation_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "Invoice"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Partial unique index (raw SQL only; Prisma can't declare it). Outside
-- multi-invoice checkouts a PaymentIntent still belongs to exactly one
-- payment row, as before this migration, so a manually entered transaction
-- id can't collide with a Stripe one and make a charge look shared. It can't
-- fail on existing rows: the old (organizationId, transactionId) key already
-- held for all of them.
CREATE UNIQUE INDEX "Payment_organizationId_transactionId_single_key"
  ON "Payment" ("organizationId", "transactionId")
  WHERE "multiInvoicePaymentId" IS NULL;
