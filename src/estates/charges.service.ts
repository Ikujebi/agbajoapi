import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { EstateCharge, Prisma } from '@prisma/client';

import { PrismaService } from '../prisma/prisma.service';
import { PermissionsService } from '../common/permissions/permissions.service';
import { NotificationsService } from '../notifications/notifications.service';
import { AuthUser } from '../common/decorators/current-user.decorator';
import { parseDate } from '../common/utils/dates';
import {
  assertEstate,
  dueDateFor,
  localYearMonth,
  periodKey,
  periodLabel,
} from './periods';
import { CreateChargeDto, UpdateChargeDto } from './dto/dues.dto';

type ChargeWithOrg = EstateCharge & {
  organization: { timezone: string; isActive: boolean };
};

const DAY_MS = 24 * 60 * 60 * 1000;

const money = (value: number) => new Prisma.Decimal(value.toFixed(2));

@Injectable()
export class ChargesService {
  private readonly log = new Logger(ChargesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly permissions: PermissionsService,
    private readonly notifications: NotificationsService,
  ) {}

  private async loadManaged(user: AuthUser, id: string) {
    const charge = await this.prisma.estateCharge.findUnique({
      where: { id },
      include: { organization: { select: { timezone: true, isActive: true } } },
    });

    if (!charge) {
      throw new NotFoundException('Charge not found.');
    }

    await this.permissions.assert(user, charge.organizationId, 'dues.manage');

    return charge;
  }

  /**
   * Creates an invoice for every unit that does not yet have one for the
   * charge's current period. It is safe to run again: units that already
   * have an invoice are skipped. Returns how many invoices were created.
   */
  async bill(charge: ChargeWithOrg, force = false, now = new Date()): Promise<number> {
    if (!charge.isActive || !charge.organization.isActive) return 0;
    if (charge.startsOn > now) return 0;

    if (charge.frequency !== 'ONE_OFF' && charge.endsOn && charge.endsOn < now) {
      return 0;
    }

    const ym = localYearMonth(now, charge.organization.timezone);
    const period = periodKey(charge.frequency, ym);

    if (!force && charge.lastBilledPeriod === period) return 0;

    const dueDate =
      charge.frequency === 'ONE_OFF'
        ? (charge.dueDate ?? new Date(now.getTime() + 14 * DAY_MS))
        : dueDateFor(charge.frequency, ym, charge.dueDay);

    const label = periodLabel(charge.frequency, ym);
    const title = label ? `${charge.name}: ${label}` : charge.name;

    const [units, existing] = await Promise.all([
      this.prisma.estateUnit.findMany({
        where: {
          organizationId: charge.organizationId,
          isActive: true,
          ...(charge.unitType
            ? { unitType: { equals: charge.unitType, mode: 'insensitive' } }
            : {}),
        },
        select: {
          id: true,
          ownerId: true,
          occupancies: {
            where: { endAt: null },
            select: { userId: true, isPrimary: true },
          },
        },
      }),
      this.prisma.estateInvoice.findMany({
        where: { chargeId: charge.id, period },
        select: { estateUnitId: true },
      }),
    ]);

    const billed = new Set(existing.map((row) => row.estateUnitId));

    // Invoices go to the primary occupant, then any occupant, then the owner.
    const rows = units
      .filter((unit) => !billed.has(unit.id))
      .map((unit) => {
        const primary =
          unit.occupancies.find((o) => o.isPrimary) ?? unit.occupancies[0];

        return {
          organizationId: charge.organizationId,
          chargeId: charge.id,
          estateUnitId: unit.id,
          billedToId: primary?.userId ?? unit.ownerId ?? null,
          period,
          title,
          amount: charge.amount,
          currency: charge.currency,
          dueDate,
        };
      });

    let created = 0;

    if (rows.length > 0) {
      const result = await this.prisma.estateInvoice.createMany({
        data: rows,
        skipDuplicates: true,
      });

      created = result.count;
    }

    await this.prisma.estateCharge.update({
      where: { id: charge.id },
      data: { lastBilledPeriod: period },
    });

    const recipients = [
      ...new Set(rows.map((row) => row.billedToId).filter((id): id is string => !!id)),
    ];

    await this.notifications.send(recipients, {
      type: 'PAYMENT',
      title: `New invoice: ${title}`,
      body: `₦${charge.amount.toFixed(2)} is due by ${dueDate.toDateString()}.`,
      data: { chargeId: charge.id, organizationId: charge.organizationId },
    });

    return created;
  }

  async create(user: AuthUser, organizationId: string, dto: CreateChargeDto) {
    await assertEstate(this.prisma, organizationId);
    await this.permissions.assert(user, organizationId, 'dues.manage');

    const recurring = dto.frequency !== 'ONE_OFF';

    if (recurring && !dto.dueDay) {
      throw new BadRequestException('A recurring charge needs a dueDay (1 to 28).');
    }

    if (!recurring && !dto.dueDate) {
      throw new BadRequestException('A one-off charge needs a dueDate.');
    }

    const startsOn = dto.startsOn ? parseDate(dto.startsOn, 'startsOn') : new Date();
    const endsOn = dto.endsOn ? parseDate(dto.endsOn, 'endsOn') : undefined;
    const dueDate = dto.dueDate ? parseDate(dto.dueDate, 'dueDate') : undefined;

    if (endsOn && endsOn <= startsOn) {
      throw new BadRequestException('endsOn must be after startsOn.');
    }

    const charge = await this.prisma.estateCharge.create({
      data: {
        organizationId,
        createdById: user.id,
        name: dto.name.trim(),
        description: dto.description?.trim(),
        type: dto.type,
        amount: money(dto.amount),
        frequency: dto.frequency,
        dueDay: recurring ? dto.dueDay : null,
        dueDate: recurring ? null : dueDate,
        startsOn,
        endsOn,
        unitType: dto.unitType?.trim() || null,
      },
      include: { organization: { select: { timezone: true, isActive: true } } },
    });

    // Bill right away if the charge has already started.
    const invoicesCreated = await this.bill(charge);

    return { charge, invoicesCreated };
  }

  async list(user: AuthUser, organizationId: string) {
    await assertEstate(this.prisma, organizationId);
    await this.permissions.assert(user, organizationId, 'dues.view');

    return this.prisma.estateCharge.findMany({
      where: { organizationId },
      include: { _count: { select: { invoices: true } } },
      orderBy: [{ isActive: 'desc' }, { createdAt: 'desc' }],
    });
  }

  async update(user: AuthUser, id: string, dto: UpdateChargeDto) {
    const charge = await this.loadManaged(user, id);

    if (dto.dueDay !== undefined && charge.frequency === 'ONE_OFF') {
      throw new BadRequestException('A one-off charge has no due day.');
    }

    const endsOn = dto.endsOn ? parseDate(dto.endsOn, 'endsOn') : undefined;

    if (endsOn && endsOn <= charge.startsOn) {
      throw new BadRequestException('endsOn must be after startsOn.');
    }

    return this.prisma.estateCharge.update({
      where: { id },
      data: {
        ...(dto.name !== undefined ? { name: dto.name.trim() } : {}),
        ...(dto.description !== undefined
          ? { description: dto.description.trim() }
          : {}),
        ...(dto.amount !== undefined ? { amount: money(dto.amount) } : {}),
        ...(dto.dueDay !== undefined ? { dueDay: dto.dueDay } : {}),
        ...(endsOn ? { endsOn } : {}),
        ...(dto.isActive !== undefined ? { isActive: dto.isActive } : {}),
      },
    });
  }

  /** Bills any units added since the last run, for the current period. */
  async generate(user: AuthUser, id: string) {
    const charge = await this.loadManaged(user, id);

    return { invoicesCreated: await this.bill(charge, true) };
  }

  /** Every night, bills whichever periods have just begun. */
  @Cron(CronExpression.EVERY_DAY_AT_1AM)
  async billDueCharges(): Promise<void> {
    const charges = await this.prisma.estateCharge.findMany({
      where: { isActive: true },
      include: { organization: { select: { timezone: true, isActive: true } } },
    });

    for (const charge of charges) {
      try {
        const created = await this.bill(charge);

        if (created > 0) {
          this.log.log(`Billed ${created} invoice(s) for charge ${charge.id}`);
        }
      } catch (error) {
        this.log.error(
          `Billing failed for charge ${charge.id}: ${(error as Error).message}`,
        );
      }
    }
  }
}