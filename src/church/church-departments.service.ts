import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { PrismaService } from '../prisma/prisma.service';
import { PermissionsService } from '../common/permissions/permissions.service';
import { NotificationsService } from '../notifications/notifications.service';
import { AuthUser } from '../common/decorators/current-user.decorator';
import { ChurchAccessService } from './church-access.service';
import {
  AddDepartmentMemberDto,
  AnnounceDto,
  CreateDepartmentDto,
  SetDepartmentRoleDto,
  UpdateDepartmentDto,
} from './dto/department.dto';

const MAX_DEPARTMENTS = 50;

const PERSON = {
  id: true,
  firstName: true,
  otherNames: true,
  lastName: true,
  avatarUrl: true,
} as const;

@Injectable()
export class ChurchDepartmentsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly permissions: PermissionsService,
    private readonly access: ChurchAccessService,
    private readonly notifications: NotificationsService,
  ) {}

  // ---------- helpers ----------

  private async load(id: string) {
    const department = await this.prisma.churchDepartment.findUnique({
      where: { id },
    });

    if (!department) {
      throw new NotFoundException('Department not found.');
    }

    return department;
  }

  /** Names are unique per organization, ignoring capital letters. */
  private async assertNameFree(
    organizationId: string,
    name: string,
    exceptId?: string,
  ) {
    const clash = await this.prisma.churchDepartment.findFirst({
      where: {
        organizationId,
        name: { equals: name, mode: 'insensitive' },
        ...(exceptId ? { id: { not: exceptId } } : {}),
      },
      select: { id: true },
    });

    if (clash) {
      throw new ConflictException('A department with this name already exists.');
    }
  }

  private async isDepartmentMember(userId: string, departmentId: string) {
    const link = await this.prisma.churchDepartmentMember.findFirst({
      where: { churchDepartmentId: departmentId, churchMember: { userId } },
      select: { id: true },
    });

    return Boolean(link);
  }

  // ---------- departments ----------

  async create(user: AuthUser, organizationId: string, dto: CreateDepartmentDto) {
    await this.access.assertWorship(organizationId);
    await this.permissions.assert(user, organizationId, 'members.manage');

    const name = dto.name.trim();

    const count = await this.prisma.churchDepartment.count({
      where: { organizationId },
    });

    if (count >= MAX_DEPARTMENTS) {
      throw new BadRequestException(
        `An organization can have at most ${MAX_DEPARTMENTS} departments.`,
      );
    }

    await this.assertNameFree(organizationId, name);

    try {
      return await this.prisma.churchDepartment.create({
        data: {
          organizationId,
          name,
          description: dto.description?.trim(),
          leaderName: dto.leaderName?.trim(),
        },
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw new ConflictException('A department with this name already exists.');
      }

      throw error;
    }
  }

  /** Members see active departments. Admins can also see switched-off ones. */
  async list(user: AuthUser, organizationId: string, includeInactive = false) {
    await this.access.assertWorship(organizationId);

    const canManage = await this.permissions.can(
      user,
      organizationId,
      'members.manage',
    );

    if (!canManage) {
      await this.access.assertMember(user, organizationId);
    }

    const rows = await this.prisma.churchDepartment.findMany({
      where: {
        organizationId,
        ...(canManage && includeInactive ? {} : { isActive: true }),
      },
      include: {
        _count: { select: { members: true } },
        members: {
          where: { churchMember: { userId: user.id } },
          select: { role: true },
        },
      },
      orderBy: { name: 'asc' },
    });

    return rows.map(({ members, _count, ...department }) => ({
      ...department,
      memberCount: _count.members,
      joined: members.length > 0,
      myRole: members[0]?.role ?? null,
    }));
  }

  
    /** Get one department with the current user's membership details. */
  async getOne(user: AuthUser, id: string) {
    const department = await this.load(id);

    const canManage = await this.permissions.can(
      user,
      department.organizationId,
      'members.manage',
    );

    if (!canManage) {
      await this.access.assertMember(user, department.organizationId);

      // Ordinary members cannot view inactive departments.
      if (!department.isActive) {
        throw new NotFoundException('Department not found.');
      }
    }

    const [memberCount, membership] = await Promise.all([
      this.prisma.churchDepartmentMember.count({
        where: { churchDepartmentId: id },
      }),
      this.prisma.churchDepartmentMember.findFirst({
        where: {
          churchDepartmentId: id,
          churchMember: { userId: user.id },
        },
        select: { role: true, joinedAt: true },
      }),
    ]);

    return {
      ...department,
      memberCount,
      joined: Boolean(membership),
      myRole: membership?.role ?? null,
      joinedAt: membership?.joinedAt ?? null,
    };
  }

  /** The departments I belong to. */
  async mine(user: AuthUser, organizationId: string) {
    await this.access.assertWorship(organizationId);
    await this.access.assertMember(user, organizationId);

    const links = await this.prisma.churchDepartmentMember.findMany({
      where: {
        churchMember: { userId: user.id, organizationId },
        churchDepartment: { isActive: true },
      },
      include: {
        churchDepartment: {
          select: { id: true, name: true, description: true, leaderName: true },
        },
      },
      orderBy: { joinedAt: 'asc' },
    });

    return links.map((link) => ({
      ...link.churchDepartment,
      myRole: link.role,
      joinedAt: link.joinedAt,
    }));
  }

  async update(user: AuthUser, id: string, dto: UpdateDepartmentDto) {
    const department = await this.load(id);

    await this.permissions.assert(user, department.organizationId, 'members.manage');

    const name = dto.name?.trim();

    if (name && name.toLowerCase() !== department.name.toLowerCase()) {
      await this.assertNameFree(department.organizationId, name, id);
    }

    return this.prisma.churchDepartment.update({
      where: { id },
      data: {
        ...(name ? { name } : {}),
        ...(dto.description !== undefined
          ? { description: dto.description.trim() }
          : {}),
        ...(dto.leaderName !== undefined
          ? { leaderName: dto.leaderName.trim() }
          : {}),
        ...(dto.isActive !== undefined ? { isActive: dto.isActive } : {}),
      },
    });
  }

  /**
   * Departments are switched off, not deleted, so their member history is
   * kept and they can be brought back.
   */
  async deactivate(user: AuthUser, id: string) {
    const department = await this.load(id);

    await this.permissions.assert(user, department.organizationId, 'members.manage');

    await this.prisma.churchDepartment.update({
      where: { id },
      data: { isActive: false },
    });

    return { ok: true };
  }

  // ---------- members ----------

  /** Visible to admins and to people in the department. */
  async members(user: AuthUser, id: string) {
    const department = await this.load(id);

    const canManage = await this.permissions.can(
      user,
      department.organizationId,
      'members.view',
    );

    const canManageDepartment = await this.permissions.can(
      user,
      department.organizationId,
      'members.manage',
    );

    const isMember = await this.isDepartmentMember(user.id, id);

    // Inactive departments are visible only to department managers.
    if (!department.isActive && !canManageDepartment) {
      throw new NotFoundException('Department not found.');
    }

    // Allow members.view, members.manage, or department membership.
    if (!canManage && !canManageDepartment && !isMember) {
      throw new NotFoundException('Department not found.');
    }

    const links = await this.prisma.churchDepartmentMember.findMany({
      where: { churchDepartmentId: id },
      include: {
        churchMember: {
          select: {
            user: {
              select: PERSON,
            },
          },
        },
      },
      orderBy: { joinedAt: 'asc' },
    });

    return links.map((link) => ({
      ...link.churchMember.user,
      role: link.role,
      joinedAt: link.joinedAt,
    }));
  }

  async addMember(user: AuthUser, id: string, dto: AddDepartmentMemberDto) {
    const department = await this.load(id);

    await this.permissions.assert(user, department.organizationId, 'members.manage');

    if (!department.isActive) {
      throw new BadRequestException('This department is switched off.');
    }

    if (!(await this.access.isApprovedMember(dto.userId, department.organizationId))) {
      throw new BadRequestException(
        'Only approved members of this organization can join a department.',
      );
    }

    const member = await this.access.ensureMember(
      dto.userId,
      department.organizationId,
    );

    try {
      const link = await this.prisma.churchDepartmentMember.create({
        data: {
          churchMemberId: member.id,
          churchDepartmentId: id,
          role: dto.role?.trim(),
        },
      });

      await this.notifications.send([dto.userId], {
        title: `Welcome to ${department.name}`,
        body: dto.role
          ? `You were added to the ${department.name} department as ${dto.role.trim()}.`
          : `You were added to the ${department.name} department.`,
        data: { departmentId: id, organizationId: department.organizationId },
      });

      return link;
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw new ConflictException('That person is already in this department.');
      }

      throw error;
    }
  }

  async setRole(
    user: AuthUser,
    id: string,
    memberUserId: string,
    dto: SetDepartmentRoleDto,
  ) {
    const department = await this.load(id);

    await this.permissions.assert(user, department.organizationId, 'members.manage');

    const updated = await this.prisma.churchDepartmentMember.updateMany({
      where: {
        churchDepartmentId: id,
        churchMember: { userId: memberUserId },
      },
      data: { role: dto.role.trim() },
    });

    if (updated.count === 0) {
      throw new NotFoundException('That person is not in this department.');
    }

    return { ok: true };
  }

  /** Admins can remove anyone. Anyone can leave a department themselves. */
  async removeMember(user: AuthUser, id: string, memberUserId: string) {
    const department = await this.load(id);

    if (
      memberUserId !== user.id &&
      !(await this.permissions.can(user, department.organizationId, 'members.manage'))
    ) {
      throw new ForbiddenException('You do not have permission to do this');
    }

    await this.prisma.churchDepartmentMember.deleteMany({
      where: {
        churchDepartmentId: id,
        churchMember: { userId: memberUserId },
      },
    });

    return { ok: true };
  }

    /** Allow the current user to leave a department. */
  async leave(user: AuthUser, id: string) {
    return this.removeMember(user, id, user.id);
  }

  // ---------- announcements ----------

  /** A message to everyone in the department, through the app and as a push. */
  async announce(user: AuthUser, id: string, dto: AnnounceDto) {
    const department = await this.load(id);

    await this.permissions.assert(user, department.organizationId, 'members.manage');

    if (!department.isActive) {
      throw new BadRequestException('This department is switched off.');
    }

    const links = await this.prisma.churchDepartmentMember.findMany({
      where: {
        churchDepartmentId: id,
        churchMember: { userId: { not: user.id } },
      },
      select: { churchMember: { select: { userId: true } } },
    });

    const recipients = links.map((link) => link.churchMember.userId);

    if (recipients.length === 0) {
      throw new BadRequestException('This department has no other members yet.');
    }

    await this.notifications.send(recipients, {
      title: `${department.name}: ${dto.title.trim()}`,
      body: dto.message.trim(),
      data: { departmentId: id, organizationId: department.organizationId },
    });

    return { sent: recipients.length };
  }
}
