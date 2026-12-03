-- CreateEnum
CREATE TYPE "ChargeType" AS ENUM ('DUES', 'LEVY');

-- CreateEnum
CREATE TYPE "ChargeFrequency" AS ENUM ('ONE_OFF', 'MONTHLY', 'QUARTERLY', 'ANNUALLY');

-- CreateEnum
CREATE TYPE "InvoiceStatus" AS ENUM ('UNPAID', 'PARTIALLY_PAID', 'PAID', 'VOID');

-- CreateTable
CREATE TABLE "EstateCharge" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "createdById" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "type" "ChargeType" NOT NULL DEFAULT 'DUES',
    "amount" DECIMAL(12,2) NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'NGN',
    "frequency" "ChargeFrequency" NOT NULL DEFAULT 'MONTHLY',
    "dueDay" INTEGER,
    "dueDate" TIMESTAMP(3),
    "startsOn" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "endsOn" TIMESTAMP(3),
    "unitType" TEXT,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "lastBilledPeriod" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "EstateCharge_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "EstateInvoice" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "chargeId" TEXT NOT NULL,
    "estateUnitId" TEXT NOT NULL,
    "billedToId" TEXT,
    "period" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "amount" DECIMAL(12,2) NOT NULL,
    "amountPaid" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "currency" TEXT NOT NULL DEFAULT 'NGN',
    "dueDate" TIMESTAMP(3) NOT NULL,
    "status" "InvoiceStatus" NOT NULL DEFAULT 'UNPAID',
    "lastRemindedAt" TIMESTAMP(3),
    "voidedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "EstateInvoice_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "InvoicePayment" (
    "id" TEXT NOT NULL,
    "invoiceId" TEXT NOT NULL,
    "paymentId" TEXT,
    "recordedById" TEXT,
    "amount" DECIMAL(12,2) NOT NULL,
    "method" "PaymentMethod" NOT NULL,
    "reference" TEXT,
    "note" TEXT,
    "paidAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "InvoicePayment_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "EstateCharge_organizationId_isActive_idx" ON "EstateCharge"("organizationId", "isActive");

-- CreateIndex
CREATE INDEX "EstateInvoice_organizationId_status_dueDate_idx" ON "EstateInvoice"("organizationId", "status", "dueDate");

-- CreateIndex
CREATE INDEX "EstateInvoice_estateUnitId_status_idx" ON "EstateInvoice"("estateUnitId", "status");

-- CreateIndex
CREATE INDEX "EstateInvoice_billedToId_status_idx" ON "EstateInvoice"("billedToId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "EstateInvoice_chargeId_estateUnitId_period_key" ON "EstateInvoice"("chargeId", "estateUnitId", "period");

-- CreateIndex
CREATE UNIQUE INDEX "InvoicePayment_paymentId_key" ON "InvoicePayment"("paymentId");

-- CreateIndex
CREATE INDEX "InvoicePayment_invoiceId_paidAt_idx" ON "InvoicePayment"("invoiceId", "paidAt");

-- CreateIndex
CREATE UNIQUE INDEX "InvoicePayment_invoiceId_reference_key" ON "InvoicePayment"("invoiceId", "reference");

-- AddForeignKey
ALTER TABLE "EstateCharge" ADD CONSTRAINT "EstateCharge_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EstateCharge" ADD CONSTRAINT "EstateCharge_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EstateInvoice" ADD CONSTRAINT "EstateInvoice_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EstateInvoice" ADD CONSTRAINT "EstateInvoice_chargeId_fkey" FOREIGN KEY ("chargeId") REFERENCES "EstateCharge"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EstateInvoice" ADD CONSTRAINT "EstateInvoice_estateUnitId_fkey" FOREIGN KEY ("estateUnitId") REFERENCES "EstateUnit"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EstateInvoice" ADD CONSTRAINT "EstateInvoice_billedToId_fkey" FOREIGN KEY ("billedToId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InvoicePayment" ADD CONSTRAINT "InvoicePayment_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "EstateInvoice"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InvoicePayment" ADD CONSTRAINT "InvoicePayment_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "Payment"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InvoicePayment" ADD CONSTRAINT "InvoicePayment_recordedById_fkey" FOREIGN KEY ("recordedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
