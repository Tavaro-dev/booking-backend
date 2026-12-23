import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Redis } from 'ioredis';
import type { Prisma } from '../generated/prisma/client.js';
import type { AuthUser } from '../auth/types/auth-user.js';
import { dateRange } from '../common/date-range.js';
import { pageParams, pageResult } from '../common/pagination.js';
import type { PaginationQueryDto } from '../common/dto/pagination-query.dto.js';
import { REDIS } from '../infrastructure/redis/redis.constants.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { settlementTotals } from '../settlements/settlement-math.js';
import type { AdminBookingQueryDto } from './dto/admin-booking-query.dto.js';
import type { AdminEventQueryDto } from './dto/admin-event-query.dto.js';
import type { AdminOrganizerQueryDto } from './dto/admin-organizer-query.dto.js';
import type { AdminRefundQueryDto } from './dto/admin-refund-query.dto.js';
import type { AdminUserQueryDto } from './dto/admin-user-query.dto.js';
import type { UpdateOrganizerStatusDto } from './dto/update-organizer-status.dto.js';
import type { UpdateUserStatusDto } from './dto/update-user-status.dto.js';
import type { DateRangeQueryDto } from '../common/dto/date-range-query.dto.js';

const CAPTURED_STATUSES = ['CAPTURED', 'PARTIALLY_REFUNDED', 'REFUNDED'] as const;

@Injectable()
export class AdminService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    @Inject(REDIS) private readonly redis: Redis,
  ) {}

  async dashboard() {
    return this.cached('admin:dashboard', () => this.computeDashboard());
  }

  async listUsers(query: AdminUserQueryDto) {
    const { page, limit, skip } = pageParams(query);
    const where: Prisma.UserWhereInput = {
      ...(query.status ? { status: query.status } : {}),
      ...(query.q
        ? { email: { contains: query.q.trim().toLowerCase(), mode: 'insensitive' } }
        : {}),
      ...(dateRange(query.from, query.to)
        ? { createdAt: dateRange(query.from, query.to) }
        : {}),
    };
    const [total, rows] = await this.prisma.$transaction([
      this.prisma.user.count({ where }),
      this.prisma.user.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
        select: {
          id: true,
          email: true,
          status: true,
          createdAt: true,
          roles: { select: { role: { select: { name: true } } } },
        },
      }),
    ]);
    return pageResult(
      rows.map((row) => ({
        id: row.id,
        email: row.email,
        status: row.status,
        roles: row.roles.map((item) => item.role.name),
        createdAt: row.createdAt,
      })),
      total,
      page,
      limit,
    );
  }

  async getUser(userId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        email: true,
        status: true,
        createdAt: true,
        roles: { select: { role: { select: { name: true } } } },
      },
    });
    if (!user) {
      throw new NotFoundException('User not found');
    }
    return {
      id: user.id,
      email: user.email,
      status: user.status,
      roles: user.roles.map((item) => item.role.name),
      createdAt: user.createdAt,
    };
  }

  async updateUserStatus(
    actor: AuthUser,
    userId: string,
    dto: UpdateUserStatusDto,
  ) {
    if (actor.id === userId) {
      throw new BadRequestException('You cannot change your own status');
    }
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      include: { roles: { include: { role: true } } },
    });
    if (!user) {
      throw new NotFoundException('User not found');
    }
    const roles = user.roles.map((row) => row.role.name);
    if (
      roles.includes('SUPER_ADMIN') &&
      !actor.roles.includes('SUPER_ADMIN')
    ) {
      throw new ForbiddenException('Only a super admin can change this user');
    }

    const updated = await this.prisma.user.update({
      where: { id: userId },
      data: { status: dto.status },
      select: { id: true, email: true, status: true, createdAt: true },
    });
    if (dto.status === 'DEACTIVATED') {
      await this.prisma.authSession.updateMany({
        where: { userId, revokedAt: null },
        data: { revokedAt: new Date() },
      });
    }
    await this.audit(actor.id, 'admin.user.status', 'user', userId, {
      status: dto.status,
    });
    await this.invalidateDashboard();
    return { ...updated, roles };
  }

  async listOrganizers(query: AdminOrganizerQueryDto) {
    const { page, limit, skip } = pageParams(query);
    const where: Prisma.OrganizerWhereInput = {
      ...(query.status ? { status: query.status } : {}),
      ...(query.q
        ? {
            OR: [
              { name: { contains: query.q, mode: 'insensitive' } },
              { slug: { contains: query.q, mode: 'insensitive' } },
            ],
          }
        : {}),
      ...(dateRange(query.from, query.to)
        ? { createdAt: dateRange(query.from, query.to) }
        : {}),
    };
    const [total, rows] = await this.prisma.$transaction([
      this.prisma.organizer.count({ where }),
      this.prisma.organizer.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
        select: {
          id: true,
          name: true,
          slug: true,
          status: true,
          createdAt: true,
        },
      }),
    ]);
    return pageResult(rows, total, page, limit);
  }

  async getOrganizer(organizerId: string) {
    const organizer = await this.prisma.organizer.findUnique({
      where: { id: organizerId },
      select: {
        id: true,
        name: true,
        slug: true,
        status: true,
        createdAt: true,
        _count: { select: { events: true, members: true } },
      },
    });
    if (!organizer) {
      throw new NotFoundException('Organizer not found');
    }
    return {
      id: organizer.id,
      name: organizer.name,
      slug: organizer.slug,
      status: organizer.status,
      createdAt: organizer.createdAt,
      eventCount: organizer._count.events,
      memberCount: organizer._count.members,
    };
  }

  async updateOrganizerStatus(
    actor: AuthUser,
    organizerId: string,
    dto: UpdateOrganizerStatusDto,
  ) {
    const organizer = await this.prisma.organizer.findUnique({
      where: { id: organizerId },
    });
    if (!organizer) {
      throw new NotFoundException('Organizer not found');
    }
    const updated = await this.prisma.organizer.update({
      where: { id: organizerId },
      data: { status: dto.status },
      select: {
        id: true,
        name: true,
        slug: true,
        status: true,
        createdAt: true,
      },
    });
    await this.audit(actor.id, 'admin.organizer.status', 'organizer', organizerId, {
      status: dto.status,
    });
    await this.invalidateDashboard();
    await this.bumpCatalogVersion();
    return updated;
  }

  async listEvents(query: AdminEventQueryDto) {
    const { page, limit, skip } = pageParams(query);
    const where: Prisma.EventWhereInput = {
      ...(query.status ? { status: query.status } : {}),
      ...(query.organizerId ? { organizerId: query.organizerId } : {}),
      ...(dateRange(query.from, query.to)
        ? { createdAt: dateRange(query.from, query.to) }
        : {}),
    };
    const [total, rows] = await this.prisma.$transaction([
      this.prisma.event.count({ where }),
      this.prisma.event.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
        select: {
          id: true,
          organizerId: true,
          title: true,
          slug: true,
          status: true,
          startsAt: true,
          createdAt: true,
        },
      }),
    ]);
    return pageResult(rows, total, page, limit);
  }

  async unpublishEvent(actor: AuthUser, eventId: string) {
    const event = await this.requireEvent(eventId);
    if (event.status !== 'PUBLISHED') {
      throw new BadRequestException('Only published events can be unpublished');
    }
    const updated = await this.prisma.event.update({
      where: { id: eventId },
      data: { status: 'UNPUBLISHED' },
      select: {
        id: true,
        organizerId: true,
        title: true,
        status: true,
      },
    });
    await this.audit(actor.id, 'admin.event.unpublish', 'event', eventId);
    await this.invalidateDashboard();
    await this.bumpCatalogVersion();
    return updated;
  }

  async cancelEvent(actor: AuthUser, eventId: string) {
    const event = await this.requireEvent(eventId);
    if (event.status === 'CANCELLED' || event.status === 'COMPLETED') {
      throw new BadRequestException('Event cannot be cancelled');
    }
    const updated = await this.prisma.$transaction(async (tx) => {
      const event = await tx.event.update({
        where: { id: eventId },
        data: { status: 'CANCELLED' },
        select: {
          id: true,
          organizerId: true,
          title: true,
          status: true,
        },
      });
      await tx.booking.updateMany({
        where: { eventId, status: 'CONFIRMED' },
        data: { status: 'REFUND_DUE' },
      });
      await tx.ticket.updateMany({
        where: { eventId, status: { in: ['VALID', 'CHECKED_IN'] } },
        data: { status: 'CANCELLED' },
      });
      return event;
    });
    await this.audit(actor.id, 'admin.event.cancel', 'event', eventId);
    await this.invalidateDashboard();
    await this.bumpCatalogVersion();
    return updated;
  }

  async listBookings(query: AdminBookingQueryDto) {
    const { page, limit, skip } = pageParams(query);
    const where: Prisma.BookingWhereInput = {
      ...(query.status ? { status: query.status } : {}),
      ...(query.eventId ? { eventId: query.eventId } : {}),
      ...(query.organizerId ? { event: { organizerId: query.organizerId } } : {}),
      ...(dateRange(query.from, query.to)
        ? { createdAt: dateRange(query.from, query.to) }
        : {}),
    };
    const [total, rows] = await this.prisma.$transaction([
      this.prisma.booking.count({ where }),
      this.prisma.booking.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
        select: {
          id: true,
          userId: true,
          eventId: true,
          status: true,
          currency: true,
          subtotalMinor: true,
          discountMinor: true,
          totalMinor: true,
          createdAt: true,
          confirmedAt: true,
          event: { select: { title: true, organizerId: true } },
        },
      }),
    ]);
    return pageResult(
      rows.map((row) => this.toAdminBooking(row)),
      total,
      page,
      limit,
    );
  }

  async getBooking(bookingId: string) {
    const booking = await this.prisma.booking.findUnique({
      where: { id: bookingId },
      select: {
        id: true,
        userId: true,
        eventId: true,
        status: true,
        currency: true,
        subtotalMinor: true,
        discountMinor: true,
        totalMinor: true,
        createdAt: true,
        confirmedAt: true,
        event: { select: { title: true, organizerId: true } },
      },
    });
    if (!booking) {
      throw new NotFoundException('Booking not found');
    }
    return this.toAdminBooking(booking);
  }

  async listRefunds(query: AdminRefundQueryDto) {
    const { page, limit, skip } = pageParams(query);
    const where: Prisma.RefundWhereInput = {
      ...(query.status ? { status: query.status } : {}),
      ...(query.bookingId ? { bookingId: query.bookingId } : {}),
      ...(dateRange(query.from, query.to)
        ? { createdAt: dateRange(query.from, query.to) }
        : {}),
    };
    const [total, rows] = await this.prisma.$transaction([
      this.prisma.refund.count({ where }),
      this.prisma.refund.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
        select: {
          id: true,
          bookingId: true,
          paymentId: true,
          amountMinor: true,
          currency: true,
          status: true,
          reason: true,
          processedAt: true,
          createdAt: true,
        },
      }),
    ]);
    return pageResult(rows, total, page, limit);
  }

  async getRefund(refundId: string) {
    const refund = await this.prisma.refund.findUnique({
      where: { id: refundId },
      select: {
        id: true,
        bookingId: true,
        paymentId: true,
        amountMinor: true,
        currency: true,
        status: true,
        reason: true,
        processedAt: true,
        createdAt: true,
      },
    });
    if (!refund) {
      throw new NotFoundException('Refund not found');
    }
    return refund;
  }

  async commissionReport(query: DateRangeQueryDto) {
    const { page, limit, skip } = pageParams(query);
    const createdAt = dateRange(query.from, query.to);
    const where: Prisma.SettlementWhereInput = createdAt ? { createdAt } : {};
    const [total, rows, sums] = await this.prisma.$transaction([
      this.prisma.settlement.count({ where }),
      this.prisma.settlement.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
        select: {
          id: true,
          organizerId: true,
          status: true,
          grossMinor: true,
          refundMinor: true,
          commissionMinor: true,
          netMinor: true,
          periodStart: true,
          periodEnd: true,
          createdAt: true,
        },
      }),
      this.prisma.settlement.aggregate({
        where,
        _sum: {
          grossMinor: true,
          refundMinor: true,
          commissionMinor: true,
          netMinor: true,
        },
      }),
    ]);
    return {
      totals: {
        grossMinor: sums._sum.grossMinor ?? 0,
        refundMinor: sums._sum.refundMinor ?? 0,
        commissionMinor: sums._sum.commissionMinor ?? 0,
        netMinor: sums._sum.netMinor ?? 0,
      },
      ...pageResult(rows, total, page, limit),
    };
  }

  async revenueAnalytics(query: DateRangeQueryDto) {
    const paidAt = dateRange(query.from, query.to);
    const createdAt = dateRange(query.from, query.to);
    const paymentWhere: Prisma.PaymentWhereInput = {
      status: { in: [...CAPTURED_STATUSES] },
      ...(paidAt ? { paidAt } : {}),
    };
    const refundWhere: Prisma.RefundWhereInput = {
      status: 'PROCESSED',
      ...(createdAt ? { createdAt } : {}),
    };
    const [captured, refunded] = await Promise.all([
      this.prisma.payment.aggregate({
        where: paymentWhere,
        _sum: { amountMinor: true },
        _count: { _all: true },
      }),
      this.prisma.refund.aggregate({
        where: refundWhere,
        _sum: { amountMinor: true },
        _count: { _all: true },
      }),
    ]);
    const grossMinor = captured._sum.amountMinor ?? 0;
    const refundMinor = refunded._sum.amountMinor ?? 0;
    const totals = settlementTotals({
      grossMinor,
      refundMinor,
      commissionBps: this.config.getOrThrow<number>('PLATFORM_COMMISSION_BPS'),
    });
    return {
      paymentCount: captured._count._all,
      refundCount: refunded._count._all,
      ...totals,
    };
  }

  async bookingAnalytics(query: DateRangeQueryDto) {
    const createdAt = dateRange(query.from, query.to);
    const where: Prisma.BookingWhereInput = createdAt ? { createdAt } : {};
    const grouped = await this.prisma.booking.groupBy({
      by: ['status'],
      where,
      _count: { _all: true },
      _sum: { totalMinor: true },
    });
    const byStatus = Object.fromEntries(
      grouped.map((row) => [
        row.status,
        { count: row._count._all, totalMinor: row._sum.totalMinor ?? 0 },
      ]),
    );
    const total = grouped.reduce((sum, row) => sum + row._count._all, 0);
    return { total, byStatus };
  }

  async listAuditLogs(query: PaginationQueryDto) {
    const { page, limit, skip } = pageParams(query);
    const [total, rows] = await this.prisma.$transaction([
      this.prisma.auditLog.count(),
      this.prisma.auditLog.findMany({
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
        select: {
          id: true,
          actorUserId: true,
          action: true,
          resourceType: true,
          resourceId: true,
          createdAt: true,
        },
      }),
    ]);
    return pageResult(rows, total, page, limit);
  }

  async auditRefund(actor: AuthUser, bookingId: string, refundId: string) {
    await this.audit(actor.id, 'admin.refund.create', 'refund', refundId, {
      bookingId,
    });
    await this.invalidateDashboard();
  }

  private async computeDashboard() {
    const [
      users,
      organizers,
      events,
      bookings,
      payments,
      refunds,
    ] = await Promise.all([
      this.prisma.user.groupBy({ by: ['status'], _count: { _all: true } }),
      this.prisma.organizer.groupBy({ by: ['status'], _count: { _all: true } }),
      this.prisma.event.groupBy({ by: ['status'], _count: { _all: true } }),
      this.prisma.booking.groupBy({
        by: ['status'],
        _count: { _all: true },
        _sum: { totalMinor: true },
      }),
      this.prisma.payment.aggregate({
        where: { status: { in: [...CAPTURED_STATUSES] } },
        _sum: { amountMinor: true },
        _count: { _all: true },
      }),
      this.prisma.refund.aggregate({
        where: { status: 'PROCESSED' },
        _sum: { amountMinor: true },
      }),
    ]);

    const grossMinor = payments._sum.amountMinor ?? 0;
    const refundMinor = refunds._sum.amountMinor ?? 0;
    return {
      users: this.countMap(users),
      organizers: this.countMap(organizers),
      events: this.countMap(events),
      bookings: this.countMap(bookings),
      revenue: settlementTotals({
        grossMinor,
        refundMinor,
        commissionBps: this.config.getOrThrow<number>('PLATFORM_COMMISSION_BPS'),
      }),
    };
  }

  private countMap(
    rows: { status: string; _count: { _all: number } }[],
  ): Record<string, number> {
    return Object.fromEntries(rows.map((row) => [row.status, row._count._all]));
  }

  private toAdminBooking(booking: {
    id: string;
    userId: string | null;
    eventId: string;
    status: string;
    currency: string;
    subtotalMinor: number;
    discountMinor: number;
    totalMinor: number;
    createdAt: Date;
    confirmedAt: Date | null;
    event: { title: string; organizerId: string };
  }) {
    return {
      id: booking.id,
      userId: booking.userId,
      eventId: booking.eventId,
      organizerId: booking.event.organizerId,
      eventTitle: booking.event.title,
      status: booking.status,
      currency: booking.currency,
      subtotalMinor: booking.subtotalMinor,
      discountMinor: booking.discountMinor,
      totalMinor: booking.totalMinor,
      createdAt: booking.createdAt,
      confirmedAt: booking.confirmedAt,
    };
  }

  private async requireEvent(eventId: string) {
    const event = await this.prisma.event.findUnique({ where: { id: eventId } });
    if (!event) {
      throw new NotFoundException('Event not found');
    }
    return event;
  }

  private async audit(
    actorUserId: string,
    action: string,
    resourceType: string,
    resourceId: string,
    metadata?: Prisma.InputJsonValue,
  ) {
    await this.prisma.auditLog.create({
      data: { actorUserId, action, resourceType, resourceId, metadata },
    });
  }

  private async cached<T>(key: string, loader: () => Promise<T>): Promise<T> {
    if (this.config.get<string>('NODE_ENV') === 'test') {
      return loader();
    }
    try {
      const hit = await this.redis.get(key);
      if (hit) {
        return JSON.parse(hit) as T;
      }
    } catch {
      // Cache is optional; the database remains authoritative.
    }
    const value = await loader();
    try {
      const ttl = this.config.getOrThrow<number>('DASHBOARD_CACHE_TTL_SECONDS');
      await this.redis.set(key, JSON.stringify(value), 'EX', ttl);
    } catch {
      // Ignore cache write failures.
    }
    return value;
  }

  private async invalidateDashboard(): Promise<void> {
    try {
      await this.redis.del('admin:dashboard');
    } catch {
      // Ignore cache delete failures.
    }
  }

  private async bumpCatalogVersion(): Promise<void> {
    try {
      await this.redis.incr('events:catalog:version');
    } catch {
      // Catalog reads fall back to PostgreSQL when Redis is unavailable.
    }
  }
}
