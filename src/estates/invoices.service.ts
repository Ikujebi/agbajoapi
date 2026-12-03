import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';

import { PrismaService } from '../prisma/prisma.service';
import { PermissionsService } from '../common/permissions/permissions.service';
import { NotificationsService } from '../notifications/notifications.service';
import { AuthUser } from '../common/decorators/current-user.decorator';
import { parseDate } from '../common/utils/dates';
import { applyToInvoice } from './invoice-ledger';
import { assertEstate } from './periods';
import {
  InvoiceQueryDto,
  ManualPaymentDto,
  VoidInvoiceDto,
} from './dto/dues.dto';

const OWING = ['UNPAID', 'PARTIALLY_PAID'] as const;
const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_PAGE_SIZE = 30;

const PERSON = {
  id: true,
  firstName: true,
  otherNames: true,
  lastName: true,
} as const;

const INVOICE_INCLUDE = {
  estateUnit: { select: { id: true, unitNumber: true, building: true } },
  charge: { select: { id: true, name: true, type: true } },
  billedTo: { select: PERSON },
} satisfies Prisma.EstateInvoiceInclude;

@Injectable()
export class InvoicesService {
  private readonly log = new Logger(InvoicesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly permissions: PermissionsService,
    private readonly notifications: NotificationsService,
  ) {}

  /** Adds the balance and an overdue flag, which are not stored. */
  private decorate<
    T extends { amount: Prisma.Decimal; amountPaid: Prisma.Decimal; status: string; dueDate: Date },
  >(invoice: T) {
    return {
      ...invoice,
      balance: invoice.amount.sub(invoice.amountPaid).toFixed(2),
      overdue:
        (OWING as readonly string[]).includes(invoice.status) &&
        invoice.dueDate < new Date(),
    };
  }

  // ---------- admin: list and report ----------

  async list(user: AuthUser, organizationId: string, query: InvoiceQueryDto) {
    await assertEstate(this.prisma, organizationId);
    await this.permissions.assert(user, organizationId, 'dues.view');

    const limit = query.limit ?? DEFAULT_PAGE_SIZE;

    const where: Prisma.EstateInvoiceWhereInput = {
      organizationId,
      ...(query.status ? { status: query.status } : {}),
      ...(query.chargeId ? { chargeId: query.chargeId } : {}),
      ...(query.unitId ? { estateUnitId: query.unitId } : {}),
      ...(query.overdue
        ? { status: { in: [...OWING] }, dueDate: { lt: new Date() } }
        : {}),
    };

    const rows = await this.prisma.estateInvoice.findMany({
      where,
      include: INVOICE_INCLUDE,
      // Overdue lists start with the most overdue.
      orderBy: query.overdue
        ? [{ dueDate: 'asc' }, { id: 'asc' }]
        : [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
    });

    const hasMore = rows.length > limit;
    const items = hasMore ? rows.slice(0, limit) : rows;

    return {
      items: items.map((row) => this.decorate(row)),
      nextCursor: hasMore ? items[items.length - 1].id : null,
    };
  }

  /** Totals, the split by charge, and the units that owe the most. */
  async summary(user: AuthUser, organizationId: string) {
    await assertEstate(this.prisma, organizationId);
    await this.permissions.assert(user, organizationId, 'dues.view');

    const live: Prisma.EstateInvoiceWhereInput = {
      organizationId,
      status: { not: 'VOID' },
    };

    const [totals, byCharge, overdueRows] = await Promise.all([
      this.prisma.estateInvoice.aggregate({
        where: live,
        _sum: { amount: true, amountPaid: true },
        _count: true,
      }),
      this.prisma.estateInvoice.groupBy({
        by: ['chargeId'],
        where: live,
        _sum: { amount: true, amountPaid: true },
        _count: true,
      }),
      this.prisma.estateInvoice.findMany({
        where: {
          organizationId,
          status: { in: [...OWING] },
          dueDate: { lt: new Date() },
        },
        select: {
          amount: true,
          amountPaid: true,
          estateUnit: { select: { id: true, unitNumber: true, building: true } },
          billedTo: { select: PERSON },
        },
        take: 5000,
      }),
    ]);

    const zero = new Prisma.Decimal(0);
    const billed = totals._sum.amount ?? zero;
    const collected = totals._sum.amountPaid ?? zero;

    const charges = await this.prisma.estateCharge.findMany({
      where: { id: { in: byCharge.map((row) => row.chargeId) } },
      select: { id: true, name: true, type: true },
    });

    const chargeInfo = new Map(charges.map((charge) => [charge.id, charge]));

    // Group overdue balances by unit so the biggest debts come first.
    const owed = new Map<
      string,
      {
        unit: { id: string; unitNumber: string; building: string | null };
        billedTo: unknown;
        invoices: number;
        total: Prisma.Decimal;
      }
    >();

    let overdueTotal = zero;

    for (const row of overdueRows) {
      const balance = row.amount.sub(row.amountPaid);
      overdueTotal = overdueTotal.add(balance);

      const entry = owed.get(row.estateUnit.id) ?? {
        unit: row.estateUnit,
        billedTo: row.billedTo,
        invoices: 0,
        total: zero,
      };

      entry.invoices += 1;
      entry.total = entry.total.add(balance);
      owed.set(row.estateUnit.id, entry);
    }

    return {
      currency: 'NGN',
      invoices: totals._count,
      billed: billed.toFixed(2),
      collected: collected.toFixed(2),
      outstanding: billed.sub(collected).toFixed(2),
      collectionRate: billed.gt(0)
        ? Number(collected.div(billed).mul(100).toFixed(1))
        : null,
      overdue: overdueTotal.toFixed(2),
      byCharge: byCharge.map((row) => {
        const amount = row._sum.amount ?? zero;
        const paid = row._sum.amountPaid ?? zero;

        return {
          charge: chargeInfo.get(row.chargeId) ?? null,
          invoices: row._count,
          billed: amount.toFixed(2),
          collected: paid.toFixed(2),
          outstanding: amount.sub(paid).toFixed(2),
        };
      }),
      topDefaulters: [...owed.values()]
        .sort((a, b) => b.total.comparedTo(a.total))
        .slice(0, 50)
        .map((entry) => ({
          unit: entry.unit,
          billedTo: entry.billedTo,
          overdueInvoices: entry.invoices,
          owed: entry.total.toFixed(2),
        })),
    };
  }

  // ---------- residents ----------

  /** Invoices for units the person lives in or owns, or that are addressed to them. */
  async mine(user: AuthUser, query: InvoiceQueryDto) {
    const limit = query.limit ?? DEFAULT_PAGE_SIZE;

    const where: Prisma.EstateInvoiceWhereInput = {
      OR: [
        { billedToId: user.id },
        { estateUnit: { ownerId: user.id } },
        { estateUnit: { occupancies: { some: { userId: user.id, endAt: null } } } },
      ],
      status: query.status ?? { not: 'VOID' },
      ...(query.overdue ? { dueDate: { lt: new Date() } } : {}),
    };

    if (query.overdue) {
      where.status = { in: [...OWING] };
    }

    const rows = await this.prisma.estateInvoice.findMany({
      where,
      include: {
        ...INVOICE_INCLUDE,
        organization: { select: { id: true, name: true } },
      },
      orderBy: [{ dueDate: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
    });

    const hasMore = rows.length > limit;
    const items = hasMore ? rows.slice(0, limit) : rows;

    return {
      items: items.map((row) => this.decorate(row)),
      nextCursor: hasMore ? items[items.length - 1].id : null,
    };
  }

  /** True if the user lives in, owns, or is billed for the invoice's unit. */
  private async isResident(userId: string, invoiceId: string): Promise<boolean> {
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

  async get(user: AuthUser, id: string) {
    const invoice = await this.prisma.estateInvoice.findUnique({
      where: { id },
      include: {
        ...INVOICE_INCLUDE,
        organization: { select: { id: true, name: true } },
        payments: { orderBy: { paidAt: 'desc' } },
      },
    });

    if (!invoice) {
      throw new NotFoundException('Invoice not found.');
    }

    const allowed =
      (await this.isResident(user.id, id)) ||
      (await this.permissions.can(user, invoice.organizationId, 'dues.view'));

    if (!allowed) {
      throw new NotFoundException('Invoice not found.');
    }

    return this.decorate(invoice);
  }

  // ---------- treasurer ----------

  /** Cancels an invoice that was raised in error. Paid invoices need a refund first. */
  async voidInvoice(user: AuthUser, id: string, dto: VoidInvoiceDto) {
    const invoice = await this.prisma.estateInvoice.findUnique({ where: { id } });

    if (!invoice) {
      throw new NotFoundException('Invoice not found.');
    }

    await this.permissions.assert(user, invoice.organizationId, 'dues.manage');

    if (invoice.status === 'VOID') {
      throw new BadRequestException('This invoice is already cancelled.');
    }

    if (invoice.amountPaid.gt(0)) {
      throw new BadRequestException(
        'This invoice has payments recorded. Refund them before cancelling it.',
      );
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      const result = await tx.estateInvoice.update({
        where: { id },
        data: { status: 'VOID', voidedAt: new Date() },
      });

      await tx.auditLog.create({
        data: {
          actorId: user.id,
          organizationId: invoice.organizationId,
          action: 'DELETE',
          entityType: 'EstateInvoice',
          entityId: id,
          metadata: {
            title: invoice.title,
            amount: invoice.amount.toFixed(2),
            reason: dto.reason ?? null,
          },
        },
      });

      return result;
    });

    if (invoice.billedToId) {
      await this.notifications.send([invoice.billedToId], {
        type: 'PAYMENT',
        title: 'Invoice cancelled',
        body: `${invoice.title} was cancelled. You no longer owe it.`,
        data: { invoiceId: id },
      });
    }

    return updated;
  }

  /** Records cash or a bank transfer the treasurer received by hand. */
  async recordPayment(user: AuthUser, id: string, dto: ManualPaymentDto) {
    const invoice = await this.prisma.estateInvoice.findUnique({ where: { id } });

    if (!invoice) {
      throw new NotFoundException('Invoice not found.');
    }

    await this.permissions.assert(user, invoice.organizationId, 'dues.manage');

    const paidAt = dto.paidAt ? parseDate(dto.paidAt, 'paidAt') : new Date();

    if (paidAt.getTime() > Date.now() + DAY_MS) {
      throw new BadRequestException('paidAt cannot be in the future.');
    }

    const amount = new Prisma.Decimal(dto.amount.toFixed(2));

    let result;

    try {
      result = await this.prisma.$transaction(async (tx) => {
        const applied = await applyToInvoice(tx, {
          invoiceId: id,
          amount,
          method: dto.method,
          recordedById: user.id,
          reference: dto.reference?.trim() || undefined,
          note: dto.note?.trim(),
          paidAt,
        });

        await tx.auditLog.create({
          data: {
            actorId: user.id,
            organizationId: invoice.organizationId,
            action: 'CREATE',
            entityType: 'InvoicePayment',
            entityId: id,
            metadata: {
              amount: amount.toFixed(2),
              method: dto.method,
              reference: dto.reference ?? null,
            },
          },
        });

        return applied;
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw new ConflictException(
          'A payment with that reference is already recorded on this invoice.',
        );
      }

      throw error;
    }

    if (invoice.billedToId) {
      await this.notifications.send([invoice.billedToId], {
        type: 'PAYMENT',
        title: 'Payment received',
        body:
          result.invoice.status === 'PAID'
            ? `${invoice.title} is now fully paid. Thank you.`
            : `₦${amount.toFixed(2)} was recorded against ${invoice.title}.`,
        data: { invoiceId: id },
      });
    }

    return this.decorate(result.invoice);
  }

  // ---------- reminders ----------

  /**
   * Each morning, one message per person with invoices that are due within
   * three days or overdue. Nobody is reminded about the same invoice more
   * often than once a week.
   */
  @Cron(CronExpression.EVERY_DAY_AT_9AM)
  async sendReminders(): Promise<void> {
    try {
      const now = new Date();

      const due = await this.prisma.estateInvoice.findMany({
        where: {
          status: { in: [...OWING] },
          billedToId: { not: null },
          dueDate: { lte: new Date(now.getTime() + 3 * DAY_MS) },
          OR: [
            { lastRemindedAt: null },
            { lastRemindedAt: { lt: new Date(now.getTime() - 7 * DAY_MS) } },
          ],
          organization: { isActive: true },
        },
        select: {
          id: true,
          billedToId: true,
          amount: true,
          amountPaid: true,
          dueDate: true,
        },
        take: 2000,
      });

      if (due.length === 0) return;

      const perPerson = new Map<
        string,
        { count: number; overdue: number; total: Prisma.Decimal }
      >();

      for (const invoice of due) {
        const entry = perPerson.get(invoice.billedToId!) ?? {
          count: 0,
          overdue: 0,
          total: new Prisma.Decimal(0),
        };

        entry.count += 1;
        entry.overdue += invoice.dueDate < now ? 1 : 0;
        entry.total = entry.total.add(invoice.amount.sub(invoice.amountPaid));
        perPerson.set(invoice.billedToId!, entry);
      }

      for (const [userId, entry] of perPerson) {
        await this.notifications.send([userId], {
          type: 'PAYMENT',
          title: entry.overdue > 0 ? 'Payment overdue' : 'Payment due soon',
          body:
            `You have ${entry.count} invoice${entry.count === 1 ? '' : 's'} to pay` +
            `${entry.overdue > 0 ? `, ${entry.overdue} overdue` : ''}. ` +
            `Total: ₦${entry.total.toFixed(2)}.`,
        });
      }

      await this.prisma.estateInvoice.updateMany({
        where: { id: { in: due.map((invoice) => invoice.id) } },
        data: { lastRemindedAt: now },
      });
    } catch (error) {
      this.log.error(`Sending reminders failed: ${(error as Error).message}`);
    }
  }
}