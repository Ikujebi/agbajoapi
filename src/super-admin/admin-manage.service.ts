import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { PrismaService } from '../prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { TOP_ROLE } from '../common/permissions/permissions';
import { AuthUser } from '../common/decorators/current-user.decorator';
import { tryNormalizePhone } from '../common/utils/phone';
import {
  AdminOrgQueryDto,
  AdminUserQueryDto,
  AuditQueryDto,
  SetUserStatusDto,
  UpdateOrgAdminDto,
} from './dto/admin.dto';

const DEFAULT_PAGE_SIZE = 25;

const PERSON = {
  id: true,
  firstName: true,
  otherNames: true,
  lastName: true,
} as const;

@Injectable()
export class AdminManageService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
  ) {}

  // ---------- users ----------

  async listUsers(query: AdminUserQueryDto) {
    const limit = query.limit ?? DEFAULT_PAGE_SIZE;
    const term = query.q?.trim();

    let search: Prisma.UserWhereInput = {};

    if (term) {
      const phone = tryNormalizePhone(term);

      // Every word typed must match a name; a phone number or email also matches.
      const names: Prisma.UserWhereInput = {
        AND: term
          .split(/\s+/)
          .filter(Boolean)
          .slice(0, 4)
          .map((word) => ({
            OR: [
              { firstName: { contains: word, mode: 'insensitive' } },
              { otherNames: { contains: word, mode: 'insensitive' } },
              { lastName: { contains: word, mode: 'insensitive' } },
            ],
          })),
      };

      search = {
        OR: [
          names,
          { email: { contains: term, mode: 'insensitive' } },
          ...(phone ? [{ phone }] : []),
        ],
      };
    }

    const rows = await this.prisma.user.findMany({
      where: {
        ...search,
        ...(query.status ? { isActive: query.status === 'active' } : {}),
      },
      select: {
        ...PERSON,
        phone: true,
        email: true,
        isActive: true,
        isSuperAdmin: true,
        phoneVerifiedAt: true,
        emailVerifiedAt: true,
        createdAt: true,
        lastSeenAt: true,
        _count: { select: { memberships: true } },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
    });

    const hasMore = rows.length > limit;
    const items = hasMore ? rows.slice(0, limit) : rows;

    return {
      items,
      nextCursor: hasMore ? items[items.length - 1].id : null,
    };
  }

  async getUser(id: string) {
    const user = await this.prisma.user.findUnique({
      where: { id },
      select: {
        ...PERSON,
        phone: true,
        email: true,
        isActive: true,
        isSuperAdmin: true,
        phoneVerifiedAt: true,
        emailVerifiedAt: true,
        createdAt: true,
        lastSeenAt: true,
        memberships: {
          select: {
            id: true,
            role: true,
            status: true,
            organization: { select: { id: true, name: true, type: true } },
          },
          orderBy: { createdAt: 'desc' },
        },
        _count: {
          select: {
            listings: true,
            orders: true,
            serviceBookings: true,
            reportsFiled: true,
          },
        },
      },
    });

    if (!user) {
      throw new NotFoundException('User not found.');
    }

    return user;
  }

  /**
   * Switches an account off or back on. Deactivating signs the person out
   * everywhere: the access check runs on every request, and their refresh
   * tokens are removed so they cannot sign in again.
   */
  async setUserStatus(admin: AuthUser, id: string, dto: SetUserStatusDto) {
    if (id === admin.id) {
      throw new BadRequestException('You cannot change your own account here.');
    }

    const user = await this.prisma.user.findUnique({
      where: { id },
      select: { isActive: true, isSuperAdmin: true },
    });

    if (!user) {
      throw new NotFoundException('User not found.');
    }

    if (user.isSuperAdmin) {
      throw new BadRequestException('Platform admins cannot be changed here.');
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.user.update({ where: { id }, data: { isActive: dto.isActive } });

      if (!dto.isActive) {
        await tx.refreshToken.deleteMany({ where: { userId: id } });
      }

      await tx.auditLog.create({
        data: {
          actorId: admin.id,
          action: 'UPDATE',
          entityType: 'User',
          entityId: id,
          metadata: { isActive: dto.isActive, was: user.isActive },
        },
      });
    });

    return { id, isActive: dto.isActive };
  }

  // ---------- organizations ----------

  async listOrganizations(query: AdminOrgQueryDto) {
    const limit = query.limit ?? DEFAULT_PAGE_SIZE;
    const term = query.q?.trim();

    const rows = await this.prisma.organization.findMany({
      where: {
        ...(query.type ? { type: query.type } : {}),
        ...(term ? { name: { contains: term, mode: 'insensitive' } } : {}),
        ...(query.verified !== undefined ? { isVerified: query.verified } : {}),
        ...(query.active !== undefined ? { isActive: query.active } : {}),
      },
      select: {
        id: true,
        name: true,
        type: true,
        city: true,
        state: true,
        isVerified: true,
        isActive: true,
        createdAt: true,
        _count: { select: { memberships: true } },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
    });

    const hasMore = rows.length > limit;
    const items = hasMore ? rows.slice(0, limit) : rows;

    return {
      items,
      nextCursor: hasMore ? items[items.length - 1].id : null,
    };
  }

  /** Verifies an organization (the trust badge) or switches it off. */
  async updateOrganization(admin: AuthUser, id: string, dto: UpdateOrgAdminDto) {
    const org = await this.prisma.organization.findUnique({
      where: { id },
      select: { name: true, type: true, isVerified: true, isActive: true },
    });

    if (!org) {
      throw new NotFoundException('Organization not found.');
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      const result = await tx.organization.update({
        where: { id },
        data: {
          ...(dto.isVerified !== undefined ? { isVerified: dto.isVerified } : {}),
          ...(dto.isActive !== undefined ? { isActive: dto.isActive } : {}),
        },
        select: { id: true, name: true, isVerified: true, isActive: true },
      });

      await tx.auditLog.create({
        data: {
          actorId: admin.id,
          organizationId: id,
          action: 'UPDATE',
          entityType: 'Organization',
          entityId: id,
          metadata: {
            isVerified: dto.isVerified ?? null,
            isActive: dto.isActive ?? null,
            wasVerified: org.isVerified,
            wasActive: org.isActive,
          },
        },
      });

      return result;
    });

    // Tell the people who run it when it earns the badge.
    if (dto.isVerified === true && !org.isVerified) {
      const leaders = await this.prisma.membership.findMany({
        where: {
          organizationId: id,
          status: 'APPROVED',
          role: TOP_ROLE[org.type],
        },
        select: { userId: true },
      });

      await this.notifications.send(
        leaders.map((leader) => leader.userId),
        {
          type: 'SYSTEM',
          title: 'Organization verified',
          body: `${org.name} now has the verified badge.`,
          data: { organizationId: id },
        },
      );
    }

    return updated;
  }

  // ---------- audit trail ----------

  async auditLogs(query: AuditQueryDto) {
    const limit = query.limit ?? DEFAULT_PAGE_SIZE;

    const rows = await this.prisma.auditLog.findMany({
      where: {
        ...(query.organizationId ? { organizationId: query.organizationId } : {}),
        ...(query.actorId ? { actorId: query.actorId } : {}),
        ...(query.entityType ? { entityType: query.entityType } : {}),
        ...(query.action ? { action: query.action } : {}),
      },
      include: {
        actor: { select: PERSON },
        organization: { select: { id: true, name: true } },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
    });

    const hasMore = rows.length > limit;
    const items = hasMore ? rows.slice(0, limit) : rows;

    return {
      items,
      nextCursor: hasMore ? items[items.length - 1].id : null,
    };
  }
}
