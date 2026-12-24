import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { AuthUser } from '../auth/types/auth-user.js';
import { pageParams, pageResult } from '../common/pagination.js';
import type { PaginationQueryDto } from '../common/dto/pagination-query.dto.js';
import { OrganizerAccessService } from '../organizers/organizer-access.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { settlementTotals } from './settlement-math.js';
import type { CreateSettlementDto } from './dto/create-settlement.dto.js';

@Injectable()
export class SettlementsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: OrganizerAccessService,
    private readonly config: ConfigService,
  ) {}

  async create(
    user: AuthUser,
    organizerId: string,
    dto: CreateSettlementDto,
  ) {
    await this.access.requirePermission(user, organizerId, 'organizer.manage');
    const periodStart = new Date(dto.periodStart);
    const periodEnd = new Date(dto.periodEnd);
    if (periodEnd <= periodStart) {
      throw new BadRequestException('periodEnd must be after periodStart');
    }

    const bookings = await this.prisma.booking.findMany({
      where: {
        status: { in: ['CONFIRMED', 'REFUNDED'] },
        confirmedAt: { gte: periodStart, lte: periodEnd },
        event: { organizerId },
        settlementLines: { none: {} },
        payments: { some: { provider: 'RAZORPAY', status: { in: ['CAPTURED', 'PARTIALLY_REFUNDED', 'REFUNDED'] } } },
      },
      include: {
        payments: { include: { refunds: true } },
      },
    });

    const bps = this.config.getOrThrow<number>('PLATFORM_COMMISSION_BPS');
    const lines = bookings.map((booking) => {
      const payment = booking.payments.find((row) =>
        row.provider === 'RAZORPAY' &&
        ['CAPTURED', 'PARTIALLY_REFUNDED', 'REFUNDED'].includes(row.status),
      );
      const grossMinor = payment?.amountMinor ?? booking.totalMinor;
      const refundMinor = (payment?.refunds ?? [])
        .filter((refund) => refund.status === 'PROCESSED')
        .reduce((sum, refund) => sum + refund.amountMinor, 0);
      return {
        bookingId: booking.id,
        paymentId: payment?.id,
        refunds: payment?.refunds ?? [],
        ...settlementTotals({
          grossMinor,
          refundMinor,
          commissionBps: bps,
        }),
      };
    });

    const totals = lines.reduce(
      (sum, line) => ({
        grossMinor: sum.grossMinor + line.grossMinor,
        refundMinor: sum.refundMinor + line.refundMinor,
        commissionMinor: sum.commissionMinor + line.commissionMinor,
        netMinor: sum.netMinor + line.netMinor,
      }),
      { grossMinor: 0, refundMinor: 0, commissionMinor: 0, netMinor: 0 },
    );

    const settlement = await this.prisma.settlement.create({
      data: {
        organizerId,
        status: 'PENDING',
        grossMinor: totals.grossMinor,
        refundMinor: totals.refundMinor,
        commissionMinor: totals.commissionMinor,
        netMinor: totals.netMinor,
        periodStart,
        periodEnd,
        lines: {
          create: lines.map((line) => ({
            bookingId: line.bookingId,
            grossMinor: line.grossMinor,
            refundMinor: line.refundMinor,
            commissionMinor: line.commissionMinor,
            netMinor: line.netMinor,
          })),
        },
        reconciliations: {
          create: lines.flatMap((line) => [
            {
              paymentId: line.paymentId,
              kind: 'PAYMENT_CAPTURE',
              amountMinor: line.grossMinor,
              notes: `Booking ${line.bookingId}`,
            },
            ...line.refunds
              .filter((refund) => refund.status === 'PROCESSED')
              .map((refund) => ({
                paymentId: line.paymentId,
                refundId: refund.id,
                kind: 'REFUND',
                amountMinor: refund.amountMinor,
              })),
          ]),
        },
      },
      include: { lines: true, reconciliations: true },
    });

    return this.toSettlement(settlement);
  }

  async list(
    user: AuthUser,
    organizerId: string,
    query: PaginationQueryDto,
  ) {
    await this.access.requireMember(user, organizerId);
    const { page, limit, skip } = pageParams(query);
    const where = { organizerId };
    const total = await this.prisma.settlement.count({ where });
    const rows = await this.prisma.settlement.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      skip,
      take: limit,
    });
    return pageResult(
      rows.map((row) => this.toSettlement(row)),
      total,
      page,
      limit,
    );
  }

  async get(user: AuthUser, organizerId: string, settlementId: string) {
    await this.access.requireMember(user, organizerId);
    const settlement = await this.prisma.settlement.findFirst({
      where: { id: settlementId, organizerId },
      include: { lines: true, reconciliations: true },
    });
    if (!settlement) {
      throw new NotFoundException('Settlement not found');
    }
    return this.toSettlement(settlement);
  }

  async markPaid(user: AuthUser, organizerId: string, settlementId: string) {
    if (!this.access.isPlatformAdmin(user)) {
      await this.access.requirePermission(user, organizerId, 'organizer.manage');
    }
    const settlement = await this.prisma.settlement.findFirst({
      where: { id: settlementId, organizerId },
    });
    if (!settlement) {
      throw new NotFoundException('Settlement not found');
    }
    if (settlement.status === 'PAID') {
      throw new ConflictException('Settlement is already paid');
    }
    const updated = await this.prisma.settlement.update({
      where: { id: settlement.id },
      data: { status: 'PAID', paidAt: new Date() },
    });
    await this.prisma.auditLog.create({
      data: {
        actorUserId: user.id,
        action: 'settlement.paid',
        resourceType: 'settlement',
        resourceId: settlement.id,
      },
    });
    return this.toSettlement(updated);
  }

  private toSettlement(settlement: {
    id: string;
    organizerId: string;
    status: string;
    currency: string;
    grossMinor: number;
    refundMinor: number;
    commissionMinor: number;
    netMinor: number;
    periodStart: Date;
    periodEnd: Date;
    paidAt: Date | null;
    createdAt: Date;
    lines?: {
      bookingId: string;
      grossMinor: number;
      refundMinor: number;
      commissionMinor: number;
      netMinor: number;
    }[];
    reconciliations?: {
      id: string;
      kind: string;
      amountMinor: number;
      paymentId: string | null;
      refundId: string | null;
    }[];
  }) {
    return {
      id: settlement.id,
      organizerId: settlement.organizerId,
      status: settlement.status,
      currency: settlement.currency,
      grossMinor: settlement.grossMinor,
      refundMinor: settlement.refundMinor,
      commissionMinor: settlement.commissionMinor,
      netMinor: settlement.netMinor,
      periodStart: settlement.periodStart,
      periodEnd: settlement.periodEnd,
      paidAt: settlement.paidAt,
      createdAt: settlement.createdAt,
      lines: settlement.lines ?? [],
      reconciliations: settlement.reconciliations ?? [],
    };
  }
}
