import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { GivingType, Prisma } from '@prisma/client';

import { PrismaService } from '../prisma/prisma.service';
import { PermissionsService } from '../common/permissions/permissions.service';
import { AuthUser } from '../common/decorators/current-user.decorator';
import { GivingStatementData, PdfService } from '../documents/pdf.service';
import { ChurchAccessService } from './church-access.service';

const PERSON = {
  id: true,
  firstName: true,
  otherNames: true,
  lastName: true,
} as const;

const fullName = (person: {
  firstName: string;
  otherNames?: string | null;
  lastName: string;
}): string =>
  [person.firstName, person.otherNames, person.lastName]
    .filter((part) => part?.trim())
    .join(' ');

@Injectable()
export class ChurchStatementsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly permissions: PermissionsService,
    private readonly access: ChurchAccessService,
    private readonly pdf: PdfService,
  ) {}

  /**
   * A calendar year in Nigerian time (UTC+1, which has no daylight saving).
   * For the current year the statement runs up to now.
   */
  private yearRange(year?: number) {
    const now = new Date();

    const currentYear = Number(
      new Intl.DateTimeFormat('en-GB', {
        timeZone: 'Africa/Lagos',
        year: 'numeric',
      }).format(now),
    );

    const chosen = year ?? currentYear;

    if (chosen < 2000 || chosen > currentYear) {
      throw new BadRequestException(
        `Choose a year between 2000 and ${currentYear}.`,
      );
    }

    const from = new Date(Date.UTC(chosen, 0, 1, -1));
    const yearEnd = new Date(Date.UTC(chosen + 1, 0, 1, -1));

    return {
      year: chosen,
      from,
      yearEnd,
      to: yearEnd > now ? now : yearEnd,
    };
  }

  /**
   * Builds one member's statement. Anonymous gifts are included only when the
   * member asks for their own statement, so a treasurer's copy can never reveal
   * who gave anonymously.
   */
  private async build(
    organizationId: string,
    userId: string,
    year: number | undefined,
    includeAnonymous: boolean,
  ): Promise<GivingStatementData> {
    await this.access.assertWorship(organizationId);

    const range = this.yearRange(year);

    const [organization, user, member] = await Promise.all([
      this.prisma.organization.findUniqueOrThrow({
        where: { id: organizationId },
        select: { name: true, address: true, phone: true, email: true },
      }),
      this.prisma.user.findUnique({ where: { id: userId }, select: PERSON }),
      this.prisma.churchMember.findUnique({
        where: { userId_organizationId: { userId, organizationId } },
        select: { id: true, memberNumber: true },
      }),
    ]);

    if (!user || !member) {
      throw new NotFoundException('No giving records found for this member.');
    }

    const [gifts, pledges] = await Promise.all([
      this.prisma.givingRecord.findMany({
        where: {
          organizationId,
          churchMemberId: member.id,
          receivedAt: { gte: range.from, lt: range.yearEnd },
          ...(includeAnonymous ? {} : { isAnonymous: false }),
        },
        orderBy: { receivedAt: 'asc' },
        take: 5000,
      }),
      this.prisma.pledge.findMany({
        where: {
          organizationId,
          churchMemberId: member.id,
          createdAt: { lt: range.yearEnd },
          status: { not: 'CANCELLED' },
        },
        orderBy: { createdAt: 'asc' },
        take: 100,
      }),
    ]);

    const zero = new Prisma.Decimal(0);
    let total = zero;
    const byType = new Map<GivingType, { count: number; total: Prisma.Decimal }>();

    for (const gift of gifts) {
      total = total.add(gift.amount);

      const entry = byType.get(gift.type) ?? { count: 0, total: zero };
      entry.count += 1;
      entry.total = entry.total.add(gift.amount);
      byType.set(gift.type, entry);
    }

    return {
      organization,
      memberName: fullName(user),
      memberNumber: member.memberNumber,
      year: range.year,
      from: range.from,
      to: range.to,
      currency: gifts[0]?.currency ?? 'NGN',
      gifts: gifts.map((gift) => ({
        date: gift.receivedAt,
        type: gift.type,
        reference: gift.reference,
        notes: gift.notes,
        amount: gift.amount.toFixed(2),
      })),
      byType: [...byType.entries()].map(([type, entry]) => ({
        type,
        count: entry.count,
        total: entry.total.toFixed(2),
      })),
      total: total.toFixed(2),
      pledges: pledges.map((pledge) => ({
        title: pledge.title,
        target: pledge.targetAmount.toFixed(2),
        paid: pledge.amountPaid.toFixed(2),
        status: pledge.status,
      })),
      generatedAt: new Date(),
    };
  }

  // ---------- a member's own statement ----------

  async mine(user: AuthUser, organizationId: string, year?: number) {
    await this.access.assertMember(user, organizationId);

    return this.build(organizationId, user.id, year, true);
  }

  async minePdf(user: AuthUser, organizationId: string, year?: number) {
    const data = await this.mine(user, organizationId, year);

    return {
      filename: `giving-statement-${data.year}.pdf`,
      buffer: await this.pdf.givingStatement(data),
    };
  }

  // ---------- a treasurer producing one for a member ----------

  async forMemberPdf(
    user: AuthUser,
    organizationId: string,
    memberUserId: string,
    year?: number,
  ) {
    await this.access.assertWorship(organizationId);
    await this.permissions.assert(user, organizationId, 'giving.manage');

    const data = await this.build(organizationId, memberUserId, year, false);
    const safeName = data.memberName.replace(/[^A-Za-z0-9]+/g, '-');

    return {
      filename: `giving-statement-${data.year}-${safeName}.pdf`,
      buffer: await this.pdf.givingStatement(data),
    };
  }
}
