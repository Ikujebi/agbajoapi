import { BadRequestException } from '@nestjs/common';
import { PaymentMethod, Prisma } from '@prisma/client';

type Tx = Prisma.TransactionClient;

export interface ApplyToInvoiceArgs {
  invoiceId: string;
  amount: Prisma.Decimal;
  method: PaymentMethod;
  /** Set for online payments. It is unique, so one payment can never be applied twice. */
  paymentId?: string;
  recordedById?: string;
  reference?: string;
  note?: string;
  paidAt?: Date;
  /**
   * Online payments cannot be rejected after the money has been taken, so the
   * caller asks for the overpaid part to be returned as `excess` and dealt
   * with by hand. Manual entries reject overpayment instead.
   */
  allowOverpay?: boolean;
}

/**
 * Adds a payment to an invoice and moves it to PARTIALLY_PAID or PAID.
 * Must run inside a transaction. The invoice row is locked first so two
 * payments arriving together cannot both spend the same balance.
 */
export async function applyToInvoice(tx: Tx, args: ApplyToInvoiceArgs) {
  const zero = new Prisma.Decimal(0);

  if (args.amount.lte(0)) {
    throw new BadRequestException('The amount must be more than zero.');
  }

  await tx.$queryRaw`SELECT 1 FROM "EstateInvoice" WHERE "id" = ${args.invoiceId} FOR UPDATE`;

  const invoice = await tx.estateInvoice.findUnique({
    where: { id: args.invoiceId },
  });

  if (!invoice) {
    throw new BadRequestException('Invoice not found.');
  }

  if (invoice.status === 'VOID') {
    if (args.allowOverpay) {
      return { invoice, applied: zero, excess: args.amount };
    }

    throw new BadRequestException('This invoice was cancelled.');
  }

  const outstanding = invoice.amount.sub(invoice.amountPaid);

  let applied = args.amount;
  let excess = zero;

  if (applied.gt(outstanding)) {
    if (!args.allowOverpay) {
      throw new BadRequestException(
        `That is more than the ₦${outstanding.toFixed(2)} still owed.`,
      );
    }

    applied = outstanding;
    excess = args.amount.sub(outstanding);
  }

  // The invoice was already fully paid: the whole payment is excess.
  if (applied.lte(0)) {
    return { invoice, applied: zero, excess: args.amount };
  }

  const paidTotal = invoice.amountPaid.add(applied);

  const updated = await tx.estateInvoice.update({
    where: { id: invoice.id },
    data: {
      amountPaid: paidTotal,
      status: paidTotal.gte(invoice.amount) ? 'PAID' : 'PARTIALLY_PAID',
    },
  });

  await tx.invoicePayment.create({
    data: {
      invoiceId: invoice.id,
      paymentId: args.paymentId,
      recordedById: args.recordedById,
      amount: applied,
      method: args.method,
      reference: args.reference,
      note: args.note,
      paidAt: args.paidAt ?? new Date(),
    },
  });

  return { invoice: updated, applied, excess };
}