import { BadRequestException, NotFoundException } from '@nestjs/common';
import { ChargeFrequency } from '@prisma/client';

import { PrismaService } from '../prisma/prisma.service';

const MONTHS = [
  'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
  'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec',
];

const pad = (n: number) => String(n).padStart(2, '0');

export interface YearMonth {
  year: number;
  /** 1 to 12 */
  month: number;
}

/** The year and month it currently is in the organization's timezone. */
export function localYearMonth(date: Date, timeZone: string): YearMonth {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: 'numeric',
  }).formatToParts(date);

  const get = (type: string) =>
    Number(parts.find((part) => part.type === type)?.value);

  return { year: get('year'), month: get('month') };
}

/** A stable key per billing period, so a period is never billed twice. */
export function periodKey(freq: ChargeFrequency, ym: YearMonth): string {
  switch (freq) {
    case 'MONTHLY':
      return `${ym.year}-${pad(ym.month)}`;
    case 'QUARTERLY':
      return `${ym.year}-Q${Math.ceil(ym.month / 3)}`;
    case 'ANNUALLY':
      return `${ym.year}`;
    default:
      return 'ONE-OFF';
  }
}

export function periodLabel(freq: ChargeFrequency, ym: YearMonth): string {
  switch (freq) {
    case 'MONTHLY':
      return `${MONTHS[ym.month - 1]} ${ym.year}`;
    case 'QUARTERLY':
      return `Q${Math.ceil(ym.month / 3)} ${ym.year}`;
    case 'ANNUALLY':
      return `${ym.year}`;
    default:
      return '';
  }
}

/** Due at the end of the due day, in the first month of the period. */
export function dueDateFor(
  freq: ChargeFrequency,
  ym: YearMonth,
  dueDay: number | null,
): Date {
  const month =
    freq === 'QUARTERLY'
      ? (Math.ceil(ym.month / 3) - 1) * 3 + 1
      : freq === 'ANNUALLY'
        ? 1
        : ym.month;

  return new Date(
    Date.UTC(ym.year, month - 1, Math.min(dueDay ?? 28, 28), 23, 59, 59),
  );
}

/** The organization must exist, be active, and be an estate. */
export async function assertEstate(
  prisma: PrismaService,
  organizationId: string,
): Promise<void> {
  const org = await prisma.organization.findUnique({
    where: { id: organizationId },
    select: { type: true, isActive: true },
  });

  if (!org || !org.isActive) {
    throw new NotFoundException('Organization not found.');
  }

  if (org.type !== 'ESTATE') {
    throw new BadRequestException('This feature is only available for estates.');
  }
}