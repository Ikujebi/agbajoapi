import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Prisma, TicketStatus } from '@prisma/client';

import { PrismaService } from '../prisma/prisma.service';
import { CloudinaryService } from '../cloudinary/cloudinary.service';
import { NotificationsService } from '../notifications/notifications.service';
import { PermissionsService } from '../common/permissions/permissions.service';
import { rolesWith } from '../common/permissions/permissions';
import { AuthUser } from '../common/decorators/current-user.decorator';
import {
  CommentDto,
  CreateTicketDto,
  MyTicketQueryDto,
  TicketQueryDto,
  UpdateTicketDto,
} from './dto/ticket.dto';

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_OPEN_PER_USER = 5;
const MAX_IMAGES = 4;
const DEFAULT_PAGE_SIZE = 25;

/** Which status changes staff may make. */
const FLOW: Record<TicketStatus, TicketStatus[]> = {
  OPEN: ['IN_PROGRESS', 'RESOLVED', 'CLOSED'],
  IN_PROGRESS: ['OPEN', 'RESOLVED', 'CLOSED'],
  RESOLVED: ['OPEN', 'IN_PROGRESS', 'CLOSED'],
  CLOSED: [],
};

const PERSON = {
  id: true,
  firstName: true,
  otherNames: true,
  lastName: true,
} as const;

@Injectable()
export class TicketsService {
  private readonly log = new Logger(TicketsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly permissions: PermissionsService,
    private readonly notifications: NotificationsService,
    private readonly cloudinary: CloudinaryService,
  ) {}

  // ---------- helpers ----------

  private async loadTicket(id: string) {
    const ticket = await this.prisma.ticket.findUnique({
      where: { id },
      include: { organization: { select: { id: true, name: true, type: true } } },
    });

    if (!ticket) {
      throw new NotFoundException('Ticket not found.');
    }

    return ticket;
  }

  private isStaff(user: AuthUser, organizationId: string) {
    return this.permissions.can(user, organizationId, 'tickets.manage');
  }

  /** Loads a ticket for someone who raised it or who handles tickets there. */
  private async loadFor(user: AuthUser, id: string) {
    const ticket = await this.loadTicket(id);
    const staff = await this.isStaff(user, ticket.organizationId);

    if (ticket.userId !== user.id && !staff) {
      throw new NotFoundException('Ticket not found.');
    }

    return { ticket, staff };
  }

  private async staffIds(organizationId: string, type: Parameters<typeof rolesWith>[0]) {
    const rows = await this.prisma.membership.findMany({
      where: {
        organizationId,
        status: 'APPROVED',
        role: { in: rolesWith(type, 'tickets.manage') },
      },
      select: { userId: true },
    });

    return rows.map((row) => row.userId);
  }

  private async tell(
    userIds: string[],
    ticketId: string,
    title: string,
    body: string,
  ) {
    await this.notifications.send(userIds, {
      title,
      body,
      data: { ticketId },
    });
  }

  // ---------- raise ----------

  async create(user: AuthUser, organizationId: string, dto: CreateTicketDto) {
    const organization = await this.prisma.organization.findUnique({
      where: { id: organizationId },
      select: { id: true, name: true, type: true, isActive: true },
    });

    if (!organization || !organization.isActive) {
      throw new NotFoundException('Organization not found.');
    }

    if (!user.isSuperAdmin) {
      const membership = await this.prisma.membership.findUnique({
        where: { userId_organizationId: { userId: user.id, organizationId } },
        select: { status: true },
      });

      if (membership?.status !== 'APPROVED') {
        throw new ForbiddenException('Only approved members can raise tickets.');
      }
    }

    const open = await this.prisma.ticket.count({
      where: {
        userId: user.id,
        organizationId,
        status: { in: ['OPEN', 'IN_PROGRESS'] },
      },
    });

    if (open >= MAX_OPEN_PER_USER) {
      throw new BadRequestException(
        `You already have ${MAX_OPEN_PER_USER} open tickets here. Wait for some to be resolved first.`,
      );
    }

    const ticket = await this.prisma.ticket.create({
      data: {
        organizationId,
        userId: user.id,
        title: dto.title.trim(),
        description: dto.description.trim(),
        category: dto.category,
      },
    });

    await this.tell(
      (await this.staffIds(organizationId, organization.type)).filter(
        (id) => id !== user.id,
      ),
      ticket.id,
      `New ticket: ${ticket.title}`,
      `${ticket.category.toLowerCase()}: ${ticket.description.slice(0, 100)}`,
    );

    return ticket;
  }

  // ---------- read ----------

  /** The staff queue, most urgent first. */
  async list(user: AuthUser, organizationId: string, query: TicketQueryDto) {
    await this.permissions.assert(user, organizationId, 'tickets.manage');

    const limit = query.limit ?? DEFAULT_PAGE_SIZE;
    const term = query.q?.trim();

    const rows = await this.prisma.ticket.findMany({
      where: {
        organizationId,
        ...(query.status ? { status: query.status } : {}),
        ...(query.category ? { category: query.category } : {}),
        ...(query.priority ? { priority: query.priority } : {}),
        ...(query.assigneeId ? { assigneeId: query.assigneeId } : {}),
        ...(query.unassigned ? { assigneeId: null } : {}),
        ...(term ? { title: { contains: term, mode: 'insensitive' } } : {}),
      },
      include: {
        user: { select: PERSON },
        assignee: { select: PERSON },
        _count: { select: { comments: true } },
      },
      orderBy: [{ priority: 'asc' }, { createdAt: 'desc' }, { id: 'desc' }],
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

  /** Tickets I raised, across organizations. */
  async mine(user: AuthUser, query: MyTicketQueryDto) {
    const limit = query.limit ?? DEFAULT_PAGE_SIZE;

    const rows = await this.prisma.ticket.findMany({
      where: {
        userId: user.id,
        ...(query.organizationId ? { organizationId: query.organizationId } : {}),
        ...(query.status ? { status: query.status } : {}),
      },
      include: {
        organization: { select: { id: true, name: true } },
        assignee: { select: PERSON },
        _count: { select: { comments: { where: { isInternal: false } } } },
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

  async get(user: AuthUser, id: string) {
    const { ticket, staff } = await this.loadFor(user, id);

    const [reporter, assignee, images, comments] = await Promise.all([
      this.prisma.user.findUnique({ where: { id: ticket.userId }, select: PERSON }),
      ticket.assigneeId
        ? this.prisma.user.findUnique({
            where: { id: ticket.assigneeId },
            select: PERSON,
          })
        : null,
      this.prisma.ticketImage.findMany({
        where: { ticketId: id },
        orderBy: { createdAt: 'asc' },
      }),
      this.prisma.ticketComment.findMany({
        where: {
          ticketId: id,
          // Staff-only notes stay hidden from the person who raised the ticket.
          ...(staff ? {} : { isInternal: false }),
        },
        include: { author: { select: PERSON } },
        orderBy: { createdAt: 'asc' },
      }),
    ]);

    return { ...ticket, reporter, assignee, images, comments, canManage: staff };
  }

  // ---------- staff changes ----------

  async update(user: AuthUser, id: string, dto: UpdateTicketDto) {
    const ticket = await this.loadTicket(id);

    await this.permissions.assert(user, ticket.organizationId, 'tickets.manage');

    const changingStatus = dto.status !== undefined && dto.status !== ticket.status;

    if (changingStatus && !FLOW[ticket.status].includes(dto.status!)) {
      throw new BadRequestException(
        `A ${ticket.status.toLowerCase().replace('_', ' ')} ticket cannot become ${dto.status!.toLowerCase().replace('_', ' ')}.`,
      );
    }

    if (dto.assigneeId) {
      const handler = await this.prisma.membership.findUnique({
        where: {
          userId_organizationId: {
            userId: dto.assigneeId,
            organizationId: ticket.organizationId,
          },
        },
        select: { status: true, role: true },
      });

      const valid =
        handler?.status === 'APPROVED' &&
        rolesWith(ticket.organization.type, 'tickets.manage').includes(handler.role);

      if (!valid) {
        throw new BadRequestException(
          'Tickets can only be assigned to people who handle tickets here.',
        );
      }
    }

    const now = new Date();
    const status = changingStatus ? dto.status! : ticket.status;

    const updated = await this.prisma.ticket.update({
      where: { id },
      data: {
        ...(dto.priority !== undefined ? { priority: dto.priority } : {}),
        ...(dto.category !== undefined ? { category: dto.category } : {}),
        ...(dto.assigneeId !== undefined ? { assigneeId: dto.assigneeId } : {}),
        ...(changingStatus
          ? {
              status,
              resolvedAt: status === 'RESOLVED' ? now : null,
              closedAt: status === 'CLOSED' ? now : null,
            }
          : {}),
      },
    });

    if (changingStatus && ticket.userId !== user.id) {
      await this.tell(
        [ticket.userId],
        id,
        'Update on your ticket',
        `"${ticket.title}" is now ${status.toLowerCase().replace('_', ' ')}.`,
      );
    }

    if (
      dto.assigneeId &&
      dto.assigneeId !== ticket.assigneeId &&
      dto.assigneeId !== user.id
    ) {
      await this.tell(
        [dto.assigneeId],
        id,
        'Ticket assigned to you',
        `"${ticket.title}" was assigned to you.`,
      );
    }

    return updated;
  }

  // ---------- reopen and close (the person who raised it, or staff) ----------

  private async move(user: AuthUser, id: string, to: 'OPEN' | 'CLOSED') {
    const { ticket, staff } = await this.loadFor(user, id);

    if (ticket.status === 'CLOSED') {
      throw new BadRequestException('This ticket is already closed.');
    }

    if (to === 'OPEN' && ticket.status !== 'RESOLVED') {
      throw new BadRequestException('Only a resolved ticket can be reopened.');
    }

    // Reporters can reopen and withdraw their own tickets. Staff can always close.
    const allowed = ticket.userId === user.id || staff;

    if (!allowed) {
      throw new ForbiddenException('You cannot change this ticket.');
    }

    const now = new Date();

    const updated = await this.prisma.ticket.update({
      where: { id },
      data:
        to === 'OPEN'
          ? { status: 'OPEN', resolvedAt: null }
          : { status: 'CLOSED', closedAt: now },
    });

    if (to === 'OPEN') {
      await this.tell(
        ticket.assigneeId
          ? [ticket.assigneeId]
          : await this.staffIds(ticket.organizationId, ticket.organization.type),
        id,
        'Ticket reopened',
        `"${ticket.title}" was reopened.`,
      );
    }

    return updated;
  }

  reopen(user: AuthUser, id: string) {
    return this.move(user, id, 'OPEN');
  }

  close(user: AuthUser, id: string) {
    return this.move(user, id, 'CLOSED');
  }

  // ---------- conversation ----------

  async comment(user: AuthUser, id: string, dto: CommentDto) {
    const { ticket, staff } = await this.loadFor(user, id);

    if (ticket.status === 'CLOSED') {
      throw new BadRequestException('This ticket is closed.');
    }

    const internal = dto.internal === true;

    if (internal && !staff) {
      throw new ForbiddenException('Only staff can leave internal notes.');
    }

    const comment = await this.prisma.ticketComment.create({
      data: {
        ticketId: id,
        authorId: user.id,
        body: dto.body.trim(),
        isInternal: internal,
      },
      include: { author: { select: PERSON } },
    });

    const fromReporter = ticket.userId === user.id;

    // A first reply from staff means someone is on it. A reply on a resolved
    // ticket means the problem is not solved.
    if (!internal && !fromReporter && ticket.status === 'OPEN') {
      await this.prisma.ticket.update({
        where: { id },
        data: { status: 'IN_PROGRESS' },
      });
    }

    if (fromReporter && ticket.status === 'RESOLVED') {
      await this.prisma.ticket.update({
        where: { id },
        data: { status: 'OPEN', resolvedAt: null },
      });
    }

    if (!internal) {
      const recipients = fromReporter
        ? ticket.assigneeId
          ? [ticket.assigneeId]
          : await this.staffIds(ticket.organizationId, ticket.organization.type)
        : [ticket.userId];

      await this.tell(
        recipients.filter((recipient) => recipient !== user.id),
        id,
        `Reply on: ${ticket.title}`,
        dto.body.trim().slice(0, 120),
      );
    }

    return comment;
  }

  async addImage(user: AuthUser, id: string, file: Express.Multer.File) {
    const { ticket } = await this.loadFor(user, id);

    if (ticket.status === 'CLOSED') {
      throw new BadRequestException('This ticket is closed.');
    }

    const count = await this.prisma.ticketImage.count({ where: { ticketId: id } });

    if (count >= MAX_IMAGES) {
      throw new BadRequestException(
        `A ticket can have at most ${MAX_IMAGES} photos.`,
      );
    }

    const uploaded = await this.cloudinary.uploadImage(
      file,
      `neighborhood/tickets/${ticket.organizationId}`,
    );

    try {
      return await this.prisma.ticketImage.create({
        data: { ticketId: id, url: uploaded.url, publicId: uploaded.publicId },
      });
    } catch (error) {
      await this.cloudinary.deleteAsset(uploaded.publicId).catch(() => {
        this.log.error(`Orphaned Cloudinary asset: ${uploaded.publicId}`);
      });

      throw error;
    }
  }

  // ---------- reporting ----------

  async summary(user: AuthUser, organizationId: string) {
    await this.permissions.assert(user, organizationId, 'tickets.manage');

    const since = new Date(Date.now() - 30 * DAY_MS);

    const [byStatus, openByCategory, unassigned, oldestOpen, resolution] =
      await Promise.all([
        this.prisma.ticket.groupBy({
          by: ['status'],
          where: { organizationId },
          _count: true,
        }),
        this.prisma.ticket.groupBy({
          by: ['category'],
          where: { organizationId, status: { in: ['OPEN', 'IN_PROGRESS'] } },
          _count: true,
        }),
        this.prisma.ticket.count({
          where: {
            organizationId,
            assigneeId: null,
            status: { in: ['OPEN', 'IN_PROGRESS'] },
          },
        }),
        this.prisma.ticket.findFirst({
          where: { organizationId, status: { in: ['OPEN', 'IN_PROGRESS'] } },
          orderBy: { createdAt: 'asc' },
          select: { id: true, title: true, createdAt: true },
        }),
        this.prisma.$queryRaw<{ hours: number | null; count: number }[]>`
          SELECT AVG(EXTRACT(EPOCH FROM ("resolvedAt" - "createdAt")) / 3600)::float AS hours,
                 COUNT(*)::int AS count
          FROM "Ticket"
          WHERE "organizationId" = ${organizationId}
            AND "resolvedAt" IS NOT NULL
            AND "resolvedAt" >= ${since}`,
      ]);

    return {
      byStatus: byStatus.map((row) => ({ status: row.status, count: row._count })),
      openByCategory: openByCategory.map((row) => ({
        category: row.category,
        count: row._count,
      })),
      unassignedOpen: unassigned,
      oldestOpen,
      resolvedLast30Days: resolution[0]?.count ?? 0,
      averageHoursToResolve:
        resolution[0]?.hours === null || resolution[0]?.hours === undefined
          ? null
          : Number(resolution[0].hours.toFixed(1)),
    };
  }

  // ---------- housekeeping ----------

  /** A resolved ticket nobody has touched for a week is closed. */
  @Cron(CronExpression.EVERY_DAY_AT_10AM)
  async autoClose(): Promise<void> {
    try {
      const stale = await this.prisma.ticket.findMany({
        where: {
          status: 'RESOLVED',
          updatedAt: { lt: new Date(Date.now() - 7 * DAY_MS) },
        },
        select: { id: true, userId: true, title: true },
        take: 500,
      });

      if (stale.length === 0) return;

      await this.prisma.ticket.updateMany({
        where: { id: { in: stale.map((ticket) => ticket.id) }, status: 'RESOLVED' },
        data: { status: 'CLOSED', closedAt: new Date() },
      });

      for (const ticket of stale) {
        await this.tell(
          [ticket.userId],
          ticket.id,
          'Ticket closed',
          `"${ticket.title}" was closed after a week with no replies. Raise a new ticket if the problem is back.`,
        );
      }
    } catch (error) {
      this.log.error(`Auto-closing tickets failed: ${(error as Error).message}`);
    }
  }
}