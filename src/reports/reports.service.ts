import {
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Redis } from 'ioredis';
import type { AuthUser } from '../auth/types/auth-user.js';
import { dateRange } from '../common/date-range.js';
import { REDIS } from '../infrastructure/redis/redis.constants.js';
import { OrganizerAccessService } from '../organizers/organizer-access.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { settlementTotals } from '../settlements/settlement-math.js';
import type { AttendanceQueryDto } from './dto/attendance-query.dto.js';
import type { SalesQueryDto } from './dto/sales-query.dto.js';

@Injectable()
export class ReportsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: OrganizerAccessService,
    private readonly config: ConfigService,
    @Inject(REDIS) private readonly redis: Redis,
  ) {}

  async sales(user: AuthUser, organizerId: string, query: SalesQueryDto) {
    await this.requireFinanceAccess(user, organizerId);
    const cacheKey = `report:sales:${organizerId}:${query.from ?? ''}:${query.to ?? ''}`;
    return this.cached(cacheKey, () => this.computeSales(organizerId, query));
  }

  async attendance(
    user: AuthUser,
    organizerId: string,
    query: AttendanceQueryDto,
  ) {
    const { membership, isAdmin } = await this.access.requireMember(
      user,
      organizerId,
    );
    if (!isAdmin && membership?.role === 'GATE') {
      throw new ForbiddenException('Insufficient organizer permissions');
    }
    if (query.eventId) {
      const event = await this.prisma.event.findFirst({
        where: { id: query.eventId, organizerId },
        select: { id: true },
      });
      if (!event) {
        throw new NotFoundException('Event not found');
      }
    }

    const createdAt = dateRange(query.from, query.to);
    const ticketWhere = {
      event: { organizerId },
      ...(query.eventId ? { eventId: query.eventId } : {}),
      ...(createdAt ? { createdAt } : {}),
    };
    const grouped = await this.prisma.ticket.groupBy({
      by: ['status'],
      where: ticketWhere,
      _count: { _all: true },
    });
    const tickets = Object.fromEntries(
      grouped.map((row) => [row.status, row._count._all]),
    );
    const issued = grouped.reduce((sum, row) => sum + row._count._all, 0);
    const checkedIn = tickets.CHECKED_IN ?? 0;
    return {
      organizerId,
      eventId: query.eventId ?? null,
      issued,
      checkedIn,
      attendanceRateBps: issued === 0 ? 0 : Math.floor((checkedIn * 10_000) / issued),
      tickets,
    };
  }

  private async computeSales(organizerId: string, query: SalesQueryDto) {
    const confirmedAt = dateRange(query.from, query.to);
    const bookingWhere = {
      event: { organizerId },
      status: { in: ['CONFIRMED', 'REFUNDED'] as ('CONFIRMED' | 'REFUNDED')[] },
      ...(confirmedAt ? { confirmedAt } : {}),
    };
    const [bookings, payments, refunds] = await Promise.all([
      this.prisma.booking.aggregate({
        where: bookingWhere,
        _count: { _all: true },
        _sum: { totalMinor: true, discountMinor: true, subtotalMinor: true },
      }),
      this.prisma.payment.aggregate({
        where: {
          status: { in: ['CAPTURED', 'PARTIALLY_REFUNDED', 'REFUNDED'] },
          booking: bookingWhere,
        },
        _sum: { amountMinor: true },
      }),
      this.prisma.refund.aggregate({
        where: {
          status: 'PROCESSED',
          booking: { event: { organizerId } },
          ...(confirmedAt ? { createdAt: confirmedAt } : {}),
        },
        _sum: { amountMinor: true },
      }),
    ]);
    const grossMinor = payments._sum.amountMinor ?? 0;
    const refundMinor = refunds._sum.amountMinor ?? 0;
    return {
      organizerId,
      bookingCount: bookings._count._all,
      subtotalMinor: bookings._sum.subtotalMinor ?? 0,
      discountMinor: bookings._sum.discountMinor ?? 0,
      ...settlementTotals({
        grossMinor,
        refundMinor,
        commissionBps: this.config.getOrThrow<number>('PLATFORM_COMMISSION_BPS'),
      }),
    };
  }

  private async requireFinanceAccess(user: AuthUser, organizerId: string) {
    const access = await this.access.requireMember(user, organizerId);
    if (access.isAdmin || access.membership?.role === 'OWNER') {
      return;
    }
    throw new ForbiddenException('Financial reports require organizer ownership');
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
      // Cache is optional.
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
}
