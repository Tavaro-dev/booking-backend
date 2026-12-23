import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { Coupon, Prisma } from '../generated/prisma/client.js';
import type { AuthUser } from '../auth/types/auth-user.js';
import { OrganizerAccessService } from '../organizers/organizer-access.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { priceLines } from '../bookings/booking-pricing.js';
import { applyDiscount, calculateDiscountMinor } from './coupon-math.js';
import type { CreateCouponDto } from './dto/create-coupon.dto.js';
import type { ValidateCouponDto } from './dto/validate-coupon.dto.js';

type CouponRow = {
  id: string;
  organizer_id: string | null;
  event_id: string | null;
  code: string;
  discount_type: 'FIXED' | 'PERCENTAGE';
  discount_value: number;
  max_discount_minor: number | null;
  min_order_minor: number;
  usage_limit: number | null;
  per_user_limit: number;
  used_count: number;
  starts_at: Date;
  expires_at: Date;
  is_active: boolean;
};

@Injectable()
export class CouponsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: OrganizerAccessService,
  ) {}

  async create(user: AuthUser, organizerId: string, dto: CreateCouponDto) {
    await this.access.requirePermission(user, organizerId, 'events.manage');
    if (dto.discountType === 'PERCENTAGE' && dto.discountValue > 100) {
      throw new BadRequestException('Percentage discounts cannot exceed 100');
    }
    if (dto.eventId) {
      const event = await this.prisma.event.findFirst({
        where: { id: dto.eventId, organizerId },
      });
      if (!event) {
        throw new BadRequestException('Event does not belong to this organizer');
      }
    }

    try {
      const coupon = await this.prisma.coupon.create({
        data: {
          organizerId,
          eventId: dto.eventId,
          code: dto.code.trim().toUpperCase(),
          discountType: dto.discountType,
          discountValue: dto.discountValue,
          maxDiscountMinor: dto.maxDiscountMinor,
          minOrderMinor: dto.minOrderMinor ?? 0,
          usageLimit: dto.usageLimit,
          perUserLimit: dto.perUserLimit ?? 1,
          startsAt: new Date(dto.startsAt),
          expiresAt: new Date(dto.expiresAt),
          isActive: dto.isActive ?? true,
        },
      });
      return this.toCoupon(coupon);
    } catch (error) {
      if (
        typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        (error as { code?: string }).code === 'P2002'
      ) {
        throw new ConflictException('Coupon code already exists');
      }
      throw error;
    }
  }

  async validate(user: AuthUser, dto: ValidateCouponDto) {
    const quote = await this.quote(user.id, dto.eventId, dto.code, dto.items);
    return quote;
  }

  async quote(
    userId: string,
    eventId: string,
    code: string,
    items: { ticketTypeId: string; quantity: number }[],
  ) {
    const priced = await this.priceEventItems(eventId, items);
    const coupon = await this.prisma.coupon.findUnique({
      where: { code: code.trim().toUpperCase() },
    });
    if (!coupon) {
      throw new NotFoundException('Coupon not found');
    }
    this.assertCouponUsable(coupon, eventId, priced.subtotalMinor);
    await this.assertCouponMatchesEvent(coupon, eventId);
    const usedByUser = await this.prisma.couponRedemption.count({
      where: { couponId: coupon.id, userId },
    });
    if (usedByUser >= coupon.perUserLimit) {
      throw new ConflictException('Coupon usage limit reached for this user');
    }
    if (coupon.usageLimit != null && coupon.usedCount >= coupon.usageLimit) {
      throw new ConflictException('Coupon usage limit reached');
    }
    const discountMinor = calculateDiscountMinor({
      discountType: coupon.discountType,
      discountValue: coupon.discountValue,
      subtotalMinor: priced.subtotalMinor,
      maxDiscountMinor: coupon.maxDiscountMinor,
    });
    return {
      couponId: coupon.id,
      code: coupon.code,
      subtotalMinor: priced.subtotalMinor,
      ...applyDiscount(priced.subtotalMinor, discountMinor),
    };
  }

  async redeemInTransaction(
    tx: Prisma.TransactionClient,
    input: {
      userId: string;
      bookingId: string;
      eventId: string;
      organizerId: string;
      code: string;
      subtotalMinor: number;
    },
  ) {
    const rows = await tx.$queryRaw<CouponRow[]>`
      SELECT id, organizer_id, event_id, code, discount_type, discount_value,
             max_discount_minor, min_order_minor, usage_limit, per_user_limit,
             used_count, starts_at, expires_at, is_active
      FROM coupons
      WHERE code = ${input.code.trim().toUpperCase()}
      FOR UPDATE
    `;
    const row = rows[0];
    if (!row) {
      throw new NotFoundException('Coupon not found');
    }
    const coupon = this.fromRow(row);
    this.assertCouponUsable(coupon, input.eventId, input.subtotalMinor);
    if (coupon.organizerId && coupon.organizerId !== input.organizerId) {
      throw new BadRequestException('Coupon is not valid for this event');
    }
    await this.assertCouponMatchesEvent(coupon, input.eventId);

    const usedByUser = await tx.couponRedemption.count({
      where: { couponId: coupon.id, userId: input.userId },
    });
    if (usedByUser >= coupon.perUserLimit) {
      throw new ConflictException('Coupon usage limit reached for this user');
    }

    const updated = await tx.$executeRaw`
      UPDATE coupons
      SET used_count = used_count + 1,
          updated_at = NOW()
      WHERE id = ${coupon.id}::uuid
        AND (usage_limit IS NULL OR used_count < usage_limit)
    `;
    if (updated !== 1) {
      throw new ConflictException('Coupon usage limit reached');
    }

    await tx.couponRedemption.create({
      data: {
        couponId: coupon.id,
        userId: input.userId,
        bookingId: input.bookingId,
      },
    });

    const discountMinor = calculateDiscountMinor({
      discountType: coupon.discountType,
      discountValue: coupon.discountValue,
      subtotalMinor: input.subtotalMinor,
      maxDiscountMinor: coupon.maxDiscountMinor,
    });
    return {
      couponId: coupon.id,
      ...applyDiscount(input.subtotalMinor, discountMinor),
    };
  }

  async releaseForBooking(
    tx: Prisma.TransactionClient,
    bookingId: string,
  ): Promise<void> {
    const redemption = await tx.couponRedemption.findUnique({
      where: { bookingId },
    });
    if (!redemption) {
      return;
    }
    await tx.$queryRaw`
      SELECT id FROM coupons WHERE id = ${redemption.couponId}::uuid FOR UPDATE
    `;
    await tx.couponRedemption.delete({ where: { id: redemption.id } });
    await tx.$executeRaw`
      UPDATE coupons
      SET used_count = GREATEST(used_count - 1, 0),
          updated_at = NOW()
      WHERE id = ${redemption.couponId}::uuid
    `;
  }

  private async priceEventItems(
    eventId: string,
    items: { ticketTypeId: string; quantity: number }[],
  ) {
    const event = await this.prisma.event.findFirst({
      where: { id: eventId, status: 'PUBLISHED', organizer: { status: 'ACTIVE' } },
      include: { ticketTypes: true },
    });
    if (!event) {
      throw new NotFoundException('Event not found');
    }
    const types = new Map(event.ticketTypes.map((row) => [row.id, row]));
    return priceLines(
      items.map((item) => {
        const ticketType = types.get(item.ticketTypeId);
        if (!ticketType) {
          throw new BadRequestException('Ticket type does not belong to this event');
        }
        return {
          ticketTypeId: item.ticketTypeId,
          quantity: item.quantity,
          unitPriceMinor: ticketType.priceMinor,
        };
      }),
    );
  }

  private async assertCouponMatchesEvent(
    coupon: { organizerId: string | null; eventId: string | null },
    eventId: string,
  ) {
    if (!coupon.organizerId) {
      return;
    }
    const event = await this.prisma.event.findUnique({
      where: { id: eventId },
      select: { organizerId: true },
    });
    if (!event || event.organizerId !== coupon.organizerId) {
      throw new BadRequestException('Coupon is not valid for this event');
    }
  }

  private assertCouponUsable(
    coupon: {
      isActive: boolean;
      startsAt: Date;
      expiresAt: Date;
      eventId: string | null;
      minOrderMinor: number;
    },
    eventId: string,
    subtotalMinor: number,
  ) {
    const now = new Date();
    if (!coupon.isActive || now < coupon.startsAt || now > coupon.expiresAt) {
      throw new BadRequestException('Coupon is not active');
    }
    if (coupon.eventId && coupon.eventId !== eventId) {
      throw new BadRequestException('Coupon is not valid for this event');
    }
    if (subtotalMinor < coupon.minOrderMinor) {
      throw new BadRequestException('Order does not meet the coupon minimum');
    }
  }

  private fromRow(row: CouponRow): Coupon {
    return {
      id: row.id,
      organizerId: row.organizer_id,
      eventId: row.event_id,
      code: row.code,
      discountType: row.discount_type,
      discountValue: Number(row.discount_value),
      maxDiscountMinor:
        row.max_discount_minor == null ? null : Number(row.max_discount_minor),
      minOrderMinor: Number(row.min_order_minor),
      usageLimit: row.usage_limit == null ? null : Number(row.usage_limit),
      perUserLimit: Number(row.per_user_limit),
      usedCount: Number(row.used_count),
      startsAt: row.starts_at,
      expiresAt: row.expires_at,
      isActive: row.is_active,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
  }

  private toCoupon(coupon: Coupon) {
    return {
      id: coupon.id,
      organizerId: coupon.organizerId,
      eventId: coupon.eventId,
      code: coupon.code,
      discountType: coupon.discountType,
      discountValue: coupon.discountValue,
      maxDiscountMinor: coupon.maxDiscountMinor,
      minOrderMinor: coupon.minOrderMinor,
      usageLimit: coupon.usageLimit,
      perUserLimit: coupon.perUserLimit,
      usedCount: coupon.usedCount,
      startsAt: coupon.startsAt,
      expiresAt: coupon.expiresAt,
      isActive: coupon.isActive,
    };
  }
}
