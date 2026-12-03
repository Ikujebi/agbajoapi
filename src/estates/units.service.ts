import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';

import { PrismaService } from '../prisma/prisma.service';
import { PermissionsService } from '../common/permissions/permissions.service';
import { AuthUser } from '../common/decorators/current-user.decorator';
import { assertEstate } from './periods';
import {
  AddOccupantDto,
  CreateUnitsDto,
  SetOwnerDto,
  UnitQueryDto,
  UpdateUnitDto,
} from './dto/dues.dto';

const PERSON = {
  id: true,
  firstName: true,
  otherNames: true,
  lastName: true,
  phone: true,
} as const;

@Injectable()
export class UnitsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly permissions: PermissionsService,
  ) {}

  /** Loads a unit and checks the caller manages its estate. */
  private async loadManaged(user: AuthUser, unitId: string) {
    const unit = await this.prisma.estateUnit.findUnique({
      where: { id: unitId },
    });

    if (!unit) {
      throw new NotFoundException('Unit not found.');
    }

    await assertEstate(this.prisma, unit.organizationId);
    await this.permissions.assert(user, unit.organizationId, 'units.manage');

    return unit;
  }

  /** Adds many units at once. Unit numbers already in use are skipped. */
  async create(user: AuthUser, organizationId: string, dto: CreateUnitsDto) {
    await assertEstate(this.prisma, organizationId);
    await this.permissions.assert(user, organizationId, 'units.manage');

    const seen = new Set<string>();
    const rows = dto.units
      .map((unit) => ({
        organizationId,
        unitNumber: unit.unitNumber.trim(),
        building: unit.building?.trim(),
        unitType: unit.unitType?.trim(),
      }))
      .filter((row) => {
        if (!row.unitNumber || seen.has(row.unitNumber)) return false;
        seen.add(row.unitNumber);
        return true;
      });

    const result = await this.prisma.estateUnit.createMany({
      data: rows,
      skipDuplicates: true,
    });

    return {
      created: result.count,
      skipped: dto.units.length - result.count,
    };
  }

  async list(user: AuthUser, organizationId: string, query: UnitQueryDto) {
    await assertEstate(this.prisma, organizationId);

    const allowed =
      (await this.permissions.can(user, organizationId, 'units.manage')) ||
      (await this.permissions.can(user, organizationId, 'dues.view'));

    if (!allowed) {
      await this.permissions.assert(user, organizationId, 'units.manage');
    }

    const q = query.q?.trim();

    return this.prisma.estateUnit.findMany({
      where: {
        organizationId,
        ...(q ? { unitNumber: { contains: q, mode: 'insensitive' } } : {}),
        ...(query.building
          ? { building: { equals: query.building.trim(), mode: 'insensitive' } }
          : {}),
      },
      include: {
        owner: { select: PERSON },
        occupancies: {
          where: { endAt: null },
          include: { user: { select: PERSON } },
          orderBy: [{ isPrimary: 'desc' }, { startAt: 'asc' }],
        },
      },
      orderBy: [{ building: 'asc' }, { unitNumber: 'asc' }],
      take: 500,
    });
  }

  async update(user: AuthUser, unitId: string, dto: UpdateUnitDto) {
    await this.loadManaged(user, unitId);

    return this.prisma.estateUnit.update({
      where: { id: unitId },
      data: {
        ...(dto.building !== undefined ? { building: dto.building.trim() } : {}),
        ...(dto.unitType !== undefined ? { unitType: dto.unitType.trim() } : {}),
        ...(dto.isActive !== undefined ? { isActive: dto.isActive } : {}),
      },
    });
  }

  async setOwner(user: AuthUser, unitId: string, dto: SetOwnerDto) {
    await this.loadManaged(user, unitId);

    if (dto.userId) {
      const owner = await this.prisma.user.findFirst({
        where: { id: dto.userId, isActive: true },
        select: { id: true },
      });

      if (!owner) {
        throw new BadRequestException('That user was not found.');
      }
    }

    return this.prisma.estateUnit.update({
      where: { id: unitId },
      data: { ownerId: dto.userId ?? null },
      include: { owner: { select: PERSON } },
    });
  }

  async addOccupant(user: AuthUser, unitId: string, dto: AddOccupantDto) {
    const unit = await this.loadManaged(user, unitId);

    const membership = await this.prisma.membership.findUnique({
      where: {
        userId_organizationId: {
          userId: dto.userId,
          organizationId: unit.organizationId,
        },
      },
      select: { status: true },
    });

    if (membership?.status !== 'APPROVED') {
      throw new BadRequestException(
        'Only approved members of this estate can be added to a unit.',
      );
    }

    const current = await this.prisma.unitOccupancy.findFirst({
      where: { estateUnitId: unitId, userId: dto.userId, endAt: null },
      select: { id: true },
    });

    if (current) {
      throw new ConflictException('That person already lives in this unit.');
    }

    return this.prisma.$transaction(async (tx) => {
      const others = await tx.unitOccupancy.count({
        where: { estateUnitId: unitId, endAt: null },
      });

      // The first person in a unit is its primary occupant by default.
      const isPrimary = dto.isPrimary ?? others === 0;

      if (isPrimary) {
        await tx.unitOccupancy.updateMany({
          where: { estateUnitId: unitId, endAt: null },
          data: { isPrimary: false },
        });
      }

      const occupancy = await tx.unitOccupancy.create({
        data: { estateUnitId: unitId, userId: dto.userId, isPrimary },
        include: { user: { select: PERSON } },
      });

      // Keep the unit shown on the membership in step.
      await tx.membership.update({
        where: {
          userId_organizationId: {
            userId: dto.userId,
            organizationId: unit.organizationId,
          },
        },
        data: { unit: unit.unitNumber },
      });

      return occupancy;
    });
  }

  async endOccupancy(user: AuthUser, occupancyId: string) {
    const occupancy = await this.prisma.unitOccupancy.findUnique({
      where: { id: occupancyId },
      include: { estateUnit: true },
    });

    if (!occupancy || occupancy.endAt) {
      throw new NotFoundException('Occupancy not found.');
    }

    await this.loadManaged(user, occupancy.estateUnitId);

    await this.prisma.$transaction(async (tx) => {
      await tx.unitOccupancy.update({
        where: { id: occupancyId },
        data: { endAt: new Date() },
      });

      await tx.membership.updateMany({
        where: {
          userId: occupancy.userId,
          organizationId: occupancy.estateUnit.organizationId,
          unit: occupancy.estateUnit.unitNumber,
        },
        data: { unit: null },
      });
    });

    return { ok: true };
  }
}