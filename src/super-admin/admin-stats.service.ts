import { Injectable } from '@nestjs/common';
import { OrderStatus, Prisma } from '@prisma/client';

import { PrismaService } from '../prisma/prisma.service';

const DAY_MS = 24 * 60 * 60 * 1000;

/** Orders that count as real sales: confirmed or later. */
const COMMITTED: OrderStatus[] = [
  'CONFIRMED',
  'PROCESSING',
  'READY_FOR_PICKUP',
  'OUT_FOR_DELIVERY',
  'DELIVERED',
];

const zero = () => new Prisma.Decimal(0);
const fmt = (value: Prisma.Decimal | null | undefined) =>
  (value ?? zero()).toFixed(2);

/** One entry per day, with zeros for days that had nothing. */
function fillDays<T extends { day: string }>(
  rows: T[],
  days: number,
  empty: Omit<T, 'day'>,
): T[] {
  const byDay = new Map(rows.map((row) => [row.day, row]));
  const result: T[] = [];

  for (let i = days - 1; i >= 0; i--) {
    const day = new Date(Date.now() - i * DAY_MS).toISOString().slice(0, 10);

    result.push(byDay.get(day) ?? ({ day, ...empty } as T));
  }

  return result;
}

@Injectable()
export class AdminStatsService {
  constructor(private readonly prisma: PrismaService) {}

  /** One screen of numbers for how the platform is doing. */
  async overview() {
    const now = new Date();
    const since7 = new Date(now.getTime() - 7 * DAY_MS);
    const since30 = new Date(now.getTime() - 30 * DAY_MS);

    const [
      usersTotal,
      usersActive,
      usersPhoneVerified,
      users7,
      users30,
      orgsByType,
      orgsVerified,
      orgs30,
      listingsActive,
      bookingsOpen,
      bookingsCompleted30,
      orders30,
      payments30,
      sms30,
      walletBalances,
      invoicesOverdue,
      reportsOpen,
      reportsReviewing,
      oldestOpenReport,
    ] = await Promise.all([
      this.prisma.user.count(),
      this.prisma.user.count({ where: { isActive: true } }),
      this.prisma.user.count({ where: { phoneVerifiedAt: { not: null } } }),
      this.prisma.user.count({ where: { createdAt: { gte: since7 } } }),
      this.prisma.user.count({ where: { createdAt: { gte: since30 } } }),
      this.prisma.organization.groupBy({
        by: ['type'],
        where: { isActive: true },
        _count: true,
      }),
      this.prisma.organization.count({ where: { isVerified: true } }),
      this.prisma.organization.count({ where: { createdAt: { gte: since30 } } }),
      this.prisma.marketplaceListing.count({ where: { status: 'ACTIVE' } }),
      this.prisma.serviceBooking.count({
        where: {
          status: { in: ['REQUESTED', 'ACCEPTED', 'SCHEDULED', 'IN_PROGRESS'] },
        },
      }),
      this.prisma.serviceBooking.count({
        where: { status: 'COMPLETED', completedAt: { gte: since30 } },
      }),
      this.prisma.order.aggregate({
        where: { status: { in: COMMITTED }, placedAt: { gte: since30 } },
        _sum: { totalAmount: true },
        _count: true,
      }),
      this.prisma.payment.groupBy({
        by: ['purpose'],
        where: { status: 'SUCCEEDED', paidAt: { gte: since30 } },
        _sum: { amount: true },
        _count: true,
      }),
      this.prisma.smsCampaign.aggregate({
        where: { createdAt: { gte: since30 } },
        _sum: { cost: true, sentCount: true, failedCount: true },
        _count: true,
      }),
      this.prisma.wallet.aggregate({ _sum: { balance: true } }),
      this.prisma.estateInvoice.aggregate({
        where: {
          status: { in: ['UNPAID', 'PARTIALLY_PAID'] },
          dueDate: { lt: now },
        },
        _sum: { amount: true, amountPaid: true },
        _count: true,
      }),
      this.prisma.report.count({ where: { status: 'OPEN' } }),
      this.prisma.report.count({ where: { status: 'REVIEWING' } }),
      this.prisma.report.findFirst({
        where: { status: 'OPEN' },
        orderBy: { createdAt: 'asc' },
        select: { createdAt: true },
      }),
    ]);

    const overdueAmount = (invoicesOverdue._sum.amount ?? zero()).sub(
      invoicesOverdue._sum.amountPaid ?? zero(),
    );

    return {
      generatedAt: now,
      users: {
        total: usersTotal,
        active: usersActive,
        phoneVerified: usersPhoneVerified,
        newLast7Days: users7,
        newLast30Days: users30,
      },
      organizations: {
        verified: orgsVerified,
        newLast30Days: orgs30,
        byType: orgsByType.map((row) => ({ type: row.type, count: row._count })),
      },
      marketplace: {
        activeListings: listingsActive,
        openBookings: bookingsOpen,
        completedBookingsLast30Days: bookingsCompleted30,
      },
      shopOrdersLast30Days: {
        orders: orders30._count,
        value: fmt(orders30._sum.totalAmount),
      },
      paymentsLast30Days: payments30.map((row) => ({
        purpose: row.purpose,
        count: row._count,
        total: fmt(row._sum.amount),
      })),
      sms: {
        campaignsLast30Days: sms30._count,
        revenueLast30Days: fmt(sms30._sum.cost),
        delivered: sms30._sum.sentCount ?? 0,
        failed: sms30._sum.failedCount ?? 0,
        // Money organizations have loaded and not yet spent.
        walletBalances: fmt(walletBalances._sum.balance),
      },
      estateDues: {
        overdueInvoices: invoicesOverdue._count,
        overdueAmount: overdueAmount.toFixed(2),
      },
      moderation: {
        openReports: reportsOpen,
        underReview: reportsReviewing,
        oldestOpenReportAt: oldestOpenReport?.createdAt ?? null,
      },
    };
  }

  /** New accounts per day (days are Nigerian local days). */
  async signups(days = 30) {
    const since = new Date(Date.now() - days * DAY_MS);

    const rows = await this.prisma.$queryRaw<{ day: Date; count: number }[]>`
      SELECT (("createdAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Africa/Lagos')::date AS day,
             COUNT(*)::int AS count
      FROM "User"
      WHERE "createdAt" >= ${since}
      GROUP BY 1
      ORDER BY 1`;

    return fillDays(
      rows.map((row) => ({
        day: row.day.toISOString().slice(0, 10),
        count: row.count,
      })),
      days,
      { count: 0 },
    );
  }

  /** Money that came in each day through online payments. */
  async payments(days = 30) {
    const since = new Date(Date.now() - days * DAY_MS);

    const rows = await this.prisma.$queryRaw<
      { day: Date; total: Prisma.Decimal; count: number }[]
    >`
      SELECT (("paidAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Africa/Lagos')::date AS day,
             SUM("amount") AS total,
             COUNT(*)::int AS count
      FROM "Payment"
      WHERE "status"::text = 'SUCCEEDED' AND "paidAt" >= ${since}
      GROUP BY 1
      ORDER BY 1`;

    return fillDays(
      rows.map((row) => ({
        day: row.day.toISOString().slice(0, 10),
        total: new Prisma.Decimal(row.total).toFixed(2),
        count: row.count,
      })),
      days,
      { total: '0.00', count: 0 },
    );
  }
}
