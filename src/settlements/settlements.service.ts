import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { AuthUser } from '../auth/types/auth-user.js';
import { pageParams, pageResult } from '../common/pagination.js';
import type { PaginationQueryDto } from '../common/dto/pagination-query.dto.js';
import { OrganizerAccessService } from '../organizers/organizer-access.service.js';
import type { Prisma } from '../generated/prisma/client.js';
import { AUTOMATIC_REFUND } from '../payments/payments.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { lateRefund, settlementTotals } from './settlement-math.js';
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

    const settlement = await this.prisma.$transaction((tx) => this.settle(tx, organizerId, periodStart, periodEnd), { timeout: 30_000 });
    return this.toSettlement(settlement);
  }

  private async settle(tx: Prisma.TransactionClient, organizerId: string, periodStart: Date, periodEnd: Date) {
    // One payout at a time, so two never take the same refund back.
    await tx.$queryRaw`SELECT id FROM organizers WHERE id = ${organizerId}::uuid FOR UPDATE`;
    const bookings = await tx.booking.findMany({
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
        ['CAPTURED', 'PARTIALLY_REFUNDED', 'REFUNDED'].includes(row.status) &&
        !row.refunds.some((refund) => refund.reason === AUTOMATIC_REFUND),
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

    const all = [...lines.map((line) => ({ ...line, adjustment: false })), ...(await this.refundedSince(tx, organizerId))];
    const totals = all.reduce(
      (sum, line) => ({
        grossMinor: sum.grossMinor + line.grossMinor,
        refundMinor: sum.refundMinor + line.refundMinor,
        commissionMinor: sum.commissionMinor + line.commissionMinor,
        netMinor: sum.netMinor + line.netMinor,
      }),
      { grossMinor: 0, refundMinor: 0, commissionMinor: 0, netMinor: 0 },
    );

    return tx.settlement.create({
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
          create: all.map((line) => ({
            bookingId: line.bookingId,
            adjustment: line.adjustment,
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
  }

  /** Money sent back to guests after their booking was paid out. The organizer already has it, so this payout is that much less. */
  private async refundedSince(tx: Prisma.TransactionClient, organizerId: string) {
    const rows = await tx.$queryRaw<{ bookingId: string; paidOut: number; commission: number; late: number }[]>`
      SELECT l.booking_id AS "bookingId", (l.gross - l.refund)::int AS "paidOut", l.commission::int AS commission,
        (least(r.refunded, l.gross) - l.refund)::int AS late
      FROM (
        SELECT line.booking_id, sum(line.gross_minor) AS gross, sum(line.refund_minor) AS refund, sum(line.commission_minor) AS commission
        FROM settlement_lines line JOIN settlements s ON s.id = line.settlement_id
        WHERE s.organizer_id = ${organizerId}::uuid GROUP BY line.booking_id
      ) l JOIN (
        -- An automatic refund returns a payment that was one too many, which was never paid out.
        SELECT f.booking_id, sum(f.amount_minor) AS refunded FROM refunds f JOIN payments p ON p.id = f.payment_id
        WHERE f.status = 'PROCESSED' AND p.provider = 'RAZORPAY' AND coalesce(f.reason, '') <> ${AUTOMATIC_REFUND}
        GROUP BY f.booking_id
      ) r ON r.booking_id = l.booking_id
      WHERE least(r.refunded, l.gross) > l.refund`;
    return rows.map((row) => ({ bookingId: row.bookingId, adjustment: true, ...lateRefund(row) }));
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
    // Tavaro pays, so only Tavaro says it did.
    if (!this.access.isPlatformAdmin(user)) {
      throw new ForbiddenException('Only a Tavaro admin can mark a payout as paid');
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
      adjustment: boolean;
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
