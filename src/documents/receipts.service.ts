import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { randomInt } from 'crypto';

import { PrismaService } from '../prisma/prisma.service';
import { PermissionsService } from '../common/permissions/permissions.service';
import { AuthUser } from '../common/decorators/current-user.decorator';
import { parseDate } from '../common/utils/dates';
import {
  PdfService,
  ReceiptData,
  ReportData,
  StatementData,
  StatementEntry,
  methodLabel,
} from '../documents/pdf.service';
import { InvoicesService } from '../estates/invoices.service';

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_STATEMENT_SPAN_MS = 5 * 366 * DAY_MS;

const PERSON = {
  id: true,
  firstName: true,
  otherNames: true,
  lastName: true,
} as const;

interface NameParts {
  firstName: string;
  otherNames?: string | null;
  lastName: string;
}

const fullName = (person: NameParts): string =>
  [person.firstName, person.otherNames, person.lastName]
    .filter((part) => part?.trim())
    .join(' ');

const unitLabel = (unit: { unitNumber: string; building: string | null }) =>
  unit.building ? `${unit.building}, ${unit.unitNumber}` : unit.unitNumber;

const group = () =>
  Array.from({ length: 5 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');

/** RCP-XXXXX-XXXXX. Random, so numbers cannot be guessed. */
const makeReceiptNumber = () => `RCP-${group()}-${group()}`;

@Injectable()
export class ReceiptsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly permissions: PermissionsService,
    private readonly invoices: InvoicesService,
    private readonly pdf: PdfService,
  ) {}

  // ---------- access ----------

  private async isResidentOfInvoice(userId: string, invoiceId: string) {
    const match = await this.prisma.estateInvoice.findFirst({
      where: {
        id: invoiceId,
        OR: [
          { billedToId: userId },
          { estateUnit: { ownerId: userId } },
          { estateUnit: { occupancies: { some: { userId, endAt: null } } } },
        ],
      },
      select: { id: true },
    });

    return Boolean(match);
  }

  private async assertUnitAccess(
    user: AuthUser,
    unit: { id: string; organizationId: string; ownerId: string | null },
  ) {
    if (unit.ownerId === user.id) return;

    const occupant = await this.prisma.unitOccupancy.findFirst({
      where: { estateUnitId: unit.id, userId: user.id, endAt: null },
      select: { id: true },
    });

    if (occupant) return;

    if (await this.permissions.can(user, unit.organizationId, 'dues.view')) return;

    throw new NotFoundException('Unit not found.');
  }

  // ---------- receipts ----------

  /** Numbers are given out the first time a receipt is requested. */
  private async ensureReceiptNumber(
    id: string,
    current: string | null,
  ): Promise<string> {
    if (current) return current;

    for (let attempt = 0; attempt < 5; attempt++) {
      const candidate = makeReceiptNumber();

      try {
        const updated = await this.prisma.invoicePayment.updateMany({
          where: { id, receiptNumber: null },
          data: { receiptNumber: candidate },
        });

        if (updated.count === 1) return candidate;

        // A parallel request got there first.
        const row = await this.prisma.invoicePayment.findUnique({
          where: { id },
          select: { receiptNumber: true },
        });

        if (row?.receiptNumber) return row.receiptNumber;
      } catch (error) {
        if (
          error instanceof Prisma.PrismaClientKnownRequestError &&
          error.code === 'P2002'
        ) {
          continue; // the number was taken, so draw another
        }

        throw error;
      }
    }

    throw new Error('Could not assign a receipt number.');
  }

  async receiptData(user: AuthUser, paymentRecordId: string): Promise<ReceiptData> {
    const record = await this.prisma.invoicePayment.findUnique({
      where: { id: paymentRecordId },
      include: {
        invoice: {
          include: {
            organization: {
              select: { name: true, address: true, phone: true, email: true },
            },
            estateUnit: { select: { unitNumber: true, building: true } },
            billedTo: { select: PERSON },
          },
        },
        payment: { include: { payer: { select: PERSON } } },
      },
    });

    if (!record) {
      throw new NotFoundException('Receipt not found.');
    }

    const allowed =
      (await this.isResidentOfInvoice(user.id, record.invoiceId)) ||
      (await this.permissions.can(user, record.invoice.organizationId, 'dues.view'));

    if (!allowed) {
      throw new NotFoundException('Receipt not found.');
    }

    const receiptNumber = await this.ensureReceiptNumber(
      record.id,
      record.receiptNumber,
    );

    const payer = record.payment?.payer ?? record.invoice.billedTo;
    const { invoice } = record;

    return {
      receiptNumber,
      organization: invoice.organization,
      paidAt: record.paidAt,
      amount: record.amount.toFixed(2),
      currency: invoice.currency,
      method: record.method,
      reference: record.reference,
      description: invoice.title,
      unitLabel: unitLabel(invoice.estateUnit),
      payerName: payer ? fullName(payer) : null,
      invoiceTotal: invoice.amount.toFixed(2),
      invoicePaidToDate: invoice.amountPaid.toFixed(2),
      invoiceBalance: invoice.amount.sub(invoice.amountPaid).toFixed(2),
      invoiceStatus: invoice.status,
    };
  }

  async receiptPdf(user: AuthUser, paymentRecordId: string) {
    const data = await this.receiptData(user, paymentRecordId);

    return {
      filename: `receipt-${data.receiptNumber}.pdf`,
      buffer: await this.pdf.receipt(
        data,
        this.config.get<string>('RECEIPT_VERIFY_URL') || undefined,
      ),
    };
  }

  /**
   * Public check that a receipt number is genuine. It reveals only what is
   * printed on the receipt itself, never who paid.
   */
  async verify(receiptNumber: string) {
    const record = await this.prisma.invoicePayment.findUnique({
      where: { receiptNumber: receiptNumber.trim().toUpperCase() },
      include: {
        invoice: {
          select: {
            title: true,
            currency: true,
            organization: { select: { name: true } },
            estateUnit: { select: { unitNumber: true, building: true } },
          },
        },
      },
    });

    if (!record) {
      throw new NotFoundException('No receipt with that number was found.');
    }

    return {
      valid: true,
      receiptNumber: record.receiptNumber,
      organization: record.invoice.organization.name,
      description: record.invoice.title,
      unit: unitLabel(record.invoice.estateUnit),
      amount: record.amount.toFixed(2),
      currency: record.invoice.currency,
      paidAt: record.paidAt,
    };
  }

  // ---------- statements ----------

  /** Every charge and payment for a unit in a period, with a running balance. */
  async statementData(
    user: AuthUser,
    unitId: string,
    fromText?: string,
    toText?: string,
  ): Promise<StatementData> {
    const unit = await this.prisma.estateUnit.findUnique({
      where: { id: unitId },
      include: {
        organization: {
          select: { name: true, address: true, phone: true, email: true },
        },
        occupancies: {
          where: { endAt: null },
          include: { user: { select: PERSON } },
        },
        owner: { select: PERSON },
      },
    });

    if (!unit) {
      throw new NotFoundException('Unit not found.');
    }

    await this.assertUnitAccess(user, unit);

    const to = toText ? parseDate(toText, 'to') : new Date();
    const from = fromText
      ? parseDate(fromText, 'from')
      : new Date(Date.UTC(to.getUTCFullYear(), 0, 1));

    if (from >= to) {
      throw new BadRequestException('"to" must be after "from".');
    }

    if (to.getTime() - from.getTime() > MAX_STATEMENT_SPAN_MS) {
      throw new BadRequestException('A statement can cover at most five years.');
    }

    const invoices = await this.prisma.estateInvoice.findMany({
      where: {
        estateUnitId: unitId,
        status: { not: 'VOID' },
        createdAt: { lt: to },
      },
      include: { payments: true },
      orderBy: { createdAt: 'asc' },
      take: 3000,
    });

    const zero = new Prisma.Decimal(0);
    let opening = zero;

    interface Event {
      date: Date;
      order: number;
      description: string;
      reference?: string | null;
      debit?: Prisma.Decimal;
      credit?: Prisma.Decimal;
    }

    const events: Event[] = [];

    for (const invoice of invoices) {
      if (invoice.createdAt < from) {
        opening = opening.add(invoice.amount);
      } else {
        events.push({
          date: invoice.createdAt,
          order: 0,
          description: invoice.title,
          debit: invoice.amount,
        });
      }

      for (const payment of invoice.payments) {
        // A payment dated before its invoice is shown on the invoice's date.
        const when =
          payment.paidAt < invoice.createdAt ? invoice.createdAt : payment.paidAt;

        if (when >= to) continue;

        if (when < from) {
          opening = opening.sub(payment.amount);
        } else {
          events.push({
            date: when,
            order: 1,
            description: `Payment by ${methodLabel(payment.method).toLowerCase()}: ${invoice.title}`,
            reference: payment.reference ?? payment.receiptNumber,
            credit: payment.amount,
          });
        }
      }
    }

    events.sort(
      (a, b) => a.date.getTime() - b.date.getTime() || a.order - b.order,
    );

    let balance = opening;
    let charged = zero;
    let paid = zero;

    const entries: StatementEntry[] = events.map((event) => {
      if (event.debit) {
        balance = balance.add(event.debit);
        charged = charged.add(event.debit);
      }

      if (event.credit) {
        balance = balance.sub(event.credit);
        paid = paid.add(event.credit);
      }

      return {
        date: event.date,
        description: event.description,
        reference: event.reference,
        debit: event.debit?.toFixed(2),
        credit: event.credit?.toFixed(2),
        balance: balance.toFixed(2),
      };
    });

    const residents = unit.occupancies.length
      ? unit.occupancies.map((o) => fullName(o.user))
      : unit.owner
        ? [fullName(unit.owner)]
        : [];

    return {
      organization: unit.organization,
      unitLabel: unitLabel(unit),
      residents,
      from,
      to,
      currency: 'NGN',
      opening: opening.toFixed(2),
      entries,
      totalCharged: charged.toFixed(2),
      totalPaid: paid.toFixed(2),
      closing: balance.toFixed(2),
      generatedAt: new Date(),
    };
  }

  async statementPdf(
    user: AuthUser,
    unitId: string,
    from?: string,
    to?: string,
  ) {
    const data = await this.statementData(user, unitId, from, to);
    const safeUnit = data.unitLabel.replace(/[^A-Za-z0-9]+/g, '-');
    const day = (date: Date) => date.toISOString().slice(0, 10);

    return {
      filename: `statement-${safeUnit}-${day(data.from)}-to-${day(data.to)}.pdf`,
      buffer: await this.pdf.statement(data),
    };
  }

  // ---------- collection report ----------

  async reportPdf(user: AuthUser, organizationId: string) {
    // The summary checks the estate and the dues.view permission.
    const summary = await this.invoices.summary(user, organizationId);

    const organization = await this.prisma.organization.findUniqueOrThrow({
      where: { id: organizationId },
      select: { name: true, address: true, phone: true, email: true },
    });

    const data: ReportData = {
      organization,
      asAt: new Date(),
      currency: summary.currency,
      billed: summary.billed,
      collected: summary.collected,
      outstanding: summary.outstanding,
      overdue: summary.overdue,
      collectionRate: summary.collectionRate,
      byCharge: summary.byCharge.map((row) => ({
        name: row.charge?.name ?? 'Removed charge',
        type: row.charge?.type ?? '',
        billed: row.billed,
        collected: row.collected,
        outstanding: row.outstanding,
      })),
      defaulters: summary.topDefaulters.map((row) => ({
        unit: unitLabel(row.unit),
        billedTo: row.billedTo ? fullName(row.billedTo as NameParts) : '-',
        invoices: row.overdueInvoices,
        owed: row.owed,
      })),
    };

    return {
      filename: `dues-report-${data.asAt.toISOString().slice(0, 10)}.pdf`,
      buffer: await this.pdf.report(data),
    };
  }
}
