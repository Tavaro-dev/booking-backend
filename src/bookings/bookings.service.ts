import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Redis } from 'ioredis';
import type { BookingStatus, Prisma } from '../generated/prisma/client.js';
import { pageParams, pageResult } from '../common/pagination.js';
import type { PaginationQueryDto } from '../common/dto/pagination-query.dto.js';
import { REDIS } from '../infrastructure/redis/redis.constants.js';
import { InventoryService } from '../inventory/inventory.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { TicketsService } from '../tickets/tickets.service.js';
import { CouponsService } from '../coupons/coupons.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import type { AuthUser } from '../auth/types/auth-user.js';
import { bookingFingerprint, priceLines } from './booking-pricing.js';
import type { CreateBookingDto } from './dto/create-booking.dto.js';
import { fits, usageOf } from '../store/capacity.js';

const HOLD_STATUSES: BookingStatus[] = [
  'PENDING',
  'RESERVED',
  'PAYMENT_PENDING',
  'PAYMENT_FAILED',
];

const BOOKING_INCLUDE = {
  items: true,
  coupon: { select: { code: true } },
  event: { select: { id: true, title: true, slug: true, startsAt: true } },
} satisfies Prisma.BookingInclude;

@Injectable()
export class BookingsService {
  private readonly holdTtlSeconds: number;

  constructor(
    private readonly prisma: PrismaService,
    private readonly inventory: InventoryService,
    private readonly tickets: TicketsService,
    private readonly coupons: CouponsService,
    private readonly notifications: NotificationsService,
    config: ConfigService,
    @Inject(REDIS) private readonly redis: Redis,
  ) {
    this.holdTtlSeconds = config.getOrThrow<number>('BOOKING_HOLD_TTL_SECONDS');
  }

  async create(
    user: AuthUser,
    dto: CreateBookingDto,
    idempotencyKey: string | undefined,
  ) {
    if (!idempotencyKey || idempotencyKey.trim().length < 8) {
      throw new BadRequestException('Idempotency-Key header is required');
    }

    const scopedKey = `${user.id}:${idempotencyKey.trim()}`;
    const existing = await this.prisma.booking.findUnique({
      where: { idempotencyKey: scopedKey },
      include: BOOKING_INCLUDE,
    });
    if (existing) {
      this.assertSameRequest(existing, dto);
      return this.toBooking(existing);
    }

    const lockKey = `booking:idem:${scopedKey}`;
    const locked = await this.acquireLock(lockKey);
    try {
      if (!locked) {
        const replay = await this.waitForIdempotentBooking(scopedKey);
        if (replay) {
          this.assertSameRequest(replay, dto);
          return this.toBooking(replay);
        }
      }

      const raced = await this.prisma.booking.findUnique({
        where: { idempotencyKey: scopedKey },
        include: BOOKING_INCLUDE,
      });
      if (raced) {
        this.assertSameRequest(raced, dto);
        return this.toBooking(raced);
      }

      const booking = await this.createReservedBooking(user, dto, scopedKey);
      await this.inventory.invalidate(dto.eventId);
      return booking;
    } catch (error) {
      if (this.isUniqueViolation(error)) {
        const replay = await this.prisma.booking.findUnique({
          where: { idempotencyKey: scopedKey },
          include: BOOKING_INCLUDE,
        });
        if (replay) {
          this.assertSameRequest(replay, dto);
          return this.toBooking(replay);
        }
      }
      throw error;
    } finally {
      if (locked) {
        await this.releaseLock(lockKey);
      }
    }
  }

  async listMine(user: AuthUser, query: PaginationQueryDto) {
    await this.expireDue();
    const { page, limit, skip } = pageParams(query);
    const where = { userId: user.id };
    const total = await this.prisma.booking.count({ where });
    const bookings = await this.prisma.booking.findMany({
      where,
      include: BOOKING_INCLUDE,
      orderBy: { createdAt: 'desc' },
      skip,
      take: limit,
    });
    return pageResult(
      bookings.map((booking) => this.toBooking(booking)),
      total,
      page,
      limit,
    );
  }

  async getMine(user: AuthUser, bookingId: string) {
    const booking = await this.prisma.booking.findFirst({
      where: { id: bookingId, userId: user.id },
      include: BOOKING_INCLUDE,
    });
    if (!booking) {
      throw new NotFoundException('Booking not found');
    }
    if (
      HOLD_STATUSES.includes(booking.status) &&
      booking.expiresAt &&
      booking.expiresAt.getTime() <= Date.now()
    ) {
      await this.expireBooking(booking.id);
      const expired = await this.prisma.booking.findFirstOrThrow({
        where: { id: booking.id, userId: user.id },
        include: BOOKING_INCLUDE,
      });
      return this.toBooking(expired);
    }
    return this.toBooking(booking);
  }

  async cancel(user: AuthUser, bookingId: string) {
    const booking = await this.prisma.booking.findFirst({
      where: { id: bookingId, userId: user.id },
    });
    if (!booking) {
      throw new NotFoundException('Booking not found');
    }

    await this.prisma.$transaction(async (tx) => {
      await this.lockBooking(tx, booking.id);
      const current = await tx.booking.findUniqueOrThrow({
        where: { id: booking.id },
        include: { reservations: true },
      });
      if (!HOLD_STATUSES.includes(current.status)) {
        throw new BadRequestException('Only held bookings can be cancelled');
      }
      await this.releaseHeldInventory(tx, current.reservations, 'RELEASED');
      await this.coupons.releaseForBooking(tx, current.id);
      await tx.booking.update({
        where: { id: current.id },
        data: { status: 'CANCELLED', cancelledAt: new Date() },
      });
    });

    await this.inventory.invalidate(booking.eventId);
    return this.getMine(user, booking.id);
  }

  async expireDue(): Promise<number> {
    const due = await this.prisma.booking.findMany({
      where: {
        status: { in: HOLD_STATUSES },
        expiresAt: { lte: new Date() },
      },
      select: { id: true, eventId: true },
      take: 50,
      orderBy: { expiresAt: 'asc' },
    });

    let expired = 0;
    for (const booking of due) {
      const didExpire = await this.expireBooking(booking.id);
      if (didExpire) {
        expired += 1;
        await this.inventory.invalidate(booking.eventId);
      }
    }
    return expired;
  }

  async confirm(bookingId: string) {
    const result = await this.confirmPaid(bookingId);
    if (result === 'unpayable') {
      throw new ConflictException('Booking cannot be confirmed');
    }
  }

  async confirmPaid(
    bookingId: string,
  ): Promise<'confirmed' | 'already_confirmed' | 'unpayable'> {
    const booking = await this.prisma.booking.findUnique({
      where: { id: bookingId },
    });
    if (!booking) {
      throw new NotFoundException('Booking not found');
    }

    const result = await this.prisma.$transaction(async (tx) => {
      // Date, event, booking: the order everything else locks them in. With the event held, a payment
      // lands either before it is cancelled or after, never in between.
      if (booking.slotId && booking.expiresAt && booking.expiresAt.getTime() <= Date.now()) {
        await tx.$queryRaw`SELECT id FROM event_slots WHERE id = ${booking.slotId}::uuid FOR UPDATE`;
      }
      await tx.$queryRaw`SELECT id FROM events WHERE id = ${booking.eventId}::uuid FOR SHARE`;
      await this.lockBooking(tx, booking.id);
      const current = await tx.booking.findUniqueOrThrow({
        where: { id: booking.id },
        include: { reservations: true, event: { select: { status: true } } },
      });
      if (current.status === 'CONFIRMED') {
        return 'already_confirmed' as const;
      }
      if (current.event.status === 'CANCELLED' && HOLD_STATUSES.includes(current.status)) {
        await this.releaseHeldInventory(tx, current.reservations, 'RELEASED');
        await this.coupons.releaseForBooking(tx, current.id);
        await tx.booking.update({
          where: { id: current.id },
          data:
            current.slotId && current.totalMinor > 0
              ? { status: 'REFUND_DUE' }
              : { status: 'CANCELLED', cancelledAt: new Date() },
        });
        return 'unpayable' as const;
      }
      if (current.expiresAt && current.expiresAt.getTime() <= Date.now()) {
        // A guest who paid just after their time ran out still gets their tickets if there's room.
        const open = HOLD_STATUSES.includes(current.status) || current.status === 'EXPIRED';
        if (current.slotId && open) {
          const fits = await this.guestSlotFits(tx, current.id, current.slotId);
          if (fits) {
            await tx.booking.update({
              where: { id: current.id },
              data: { status: 'CONFIRMED', confirmedAt: new Date() },
            });
            return 'confirmed' as const;
          }
        }
        if (HOLD_STATUSES.includes(current.status)) {
          await this.releaseHeldInventory(tx, current.reservations, 'EXPIRED');
          await this.coupons.releaseForBooking(tx, current.id);
        }
        if (open) {
          // Settled here, so a repeated payment message can't book it while the refund is being made.
          await tx.booking.update({
            where: { id: current.id },
            data: { status: current.slotId && current.totalMinor > 0 ? 'REFUND_DUE' : 'EXPIRED' },
          });
        }
        return 'unpayable' as const;
      }
      if (current.status === 'REFUND_DUE' || current.status === 'REFUNDED') {
        return 'unpayable' as const;
      }
      if (!HOLD_STATUSES.includes(current.status)) {
        return 'unpayable' as const;
      }

      for (const reservation of current.reservations) {
        if (reservation.status !== 'HELD') {
          continue;
        }
        await this.inventory.confirmSale(
          tx,
          reservation.inventoryId,
          reservation.quantity,
        );
        await tx.inventoryReservation.update({
          where: { id: reservation.id },
          data: { status: 'CONFIRMED' },
        });
      }

      await tx.booking.update({
        where: { id: current.id },
        data: { status: 'CONFIRMED', confirmedAt: new Date() },
      });
      return 'confirmed' as const;
    });

    if (result === 'confirmed' || result === 'already_confirmed') {
      await this.tickets.issueForBooking(booking.id);
      await this.notifications.enqueueBooking(booking, {
        type: 'booking.confirmed',
        dedupeKey: `booking-confirmed:${booking.id}`,
        payload: { bookingId: booking.id },
      });
      await this.notifications.enqueueBooking(booking, {
        type: 'tickets.delivered',
        dedupeKey: `tickets-delivered:${booking.id}`,
        payload: { bookingId: booking.id },
      });
    }

    await this.inventory.invalidate(booking.eventId);
    return result;
  }

  async markPaymentPending(bookingId: string): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await this.lockBooking(tx, bookingId);
      const current = await tx.booking.findUniqueOrThrow({
        where: { id: bookingId },
      });
      if (current.status === 'PAYMENT_PENDING') {
        return;
      }
      if (!HOLD_STATUSES.includes(current.status)) {
        throw new BadRequestException('Booking cannot accept payment');
      }
      if (current.expiresAt && current.expiresAt.getTime() <= Date.now()) {
        throw new ConflictException('Booking hold has expired');
      }
      await tx.booking.update({
        where: { id: bookingId },
        data: { status: 'PAYMENT_PENDING' },
      });
    });
  }

  async markPaymentFailed(bookingId: string): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await this.lockBooking(tx, bookingId);
      const current = await tx.booking.findUnique({
        where: { id: bookingId },
      });
      if (!current || !HOLD_STATUSES.includes(current.status)) {
        return; // settled already
      }
      await tx.booking.update({
        where: { id: bookingId },
        data: { status: 'PAYMENT_FAILED' },
      });
    });
  }

  async refundConfirmed(bookingId: string): Promise<void> {
    const booking = await this.prisma.booking.findUnique({
      where: { id: bookingId },
      include: { reservations: true },
    });
    if (!booking) {
      throw new NotFoundException('Booking not found');
    }

    await this.prisma.$transaction(async (tx) => {
      await this.lockBooking(tx, booking.id);
      const current = await tx.booking.findUniqueOrThrow({
        where: { id: booking.id },
        include: { reservations: true },
      });
      if (current.status === 'REFUNDED') {
        return;
      }
      if (current.status !== 'CONFIRMED') {
        throw new BadRequestException('Only confirmed bookings can be refunded');
      }

      const inventoryIds = [
        ...new Set(current.reservations.map((row) => row.inventoryId)),
      ].sort();
      for (const inventoryId of inventoryIds) {
        await tx.$queryRaw`
          SELECT id FROM ticket_inventories WHERE id = ${inventoryId}::uuid FOR UPDATE
        `;
      }

      for (const reservation of current.reservations) {
        if (reservation.status !== 'CONFIRMED') {
          continue;
        }
        await this.inventory.releaseSold(
          tx,
          reservation.inventoryId,
          reservation.quantity,
        );
        await tx.inventoryReservation.update({
          where: { id: reservation.id },
          data: { status: 'RELEASED', releasedAt: new Date() },
        });
      }

      await tx.ticket.updateMany({
        where: {
          bookingId: current.id,
          status: { in: ['VALID', 'CHECKED_IN'] },
        },
        data: { status: 'REFUNDED' },
      });

      await tx.booking.update({
        where: { id: current.id },
        data: { status: 'REFUNDED' },
      });
    });

    await this.inventory.invalidate(booking.eventId);
  }

  private async createReservedBooking(
    user: AuthUser,
    dto: CreateBookingDto,
    scopedKey: string,
  ) {
    const merged = this.mergeItems(dto.items);
    const event = await this.prisma.event.findUnique({
      where: { id: dto.eventId },
      include: {
        ticketTypes: true,
        organizer: { select: { status: true } },
        _count: { select: { slots: true } },
      },
    });
    if (
      !event ||
      event.status !== 'PUBLISHED' ||
      event.organizer.status !== 'ACTIVE'
    ) {
      throw new NotFoundException('Event not found');
    }
    // An event with dates is sold by the store, which checks its password, hidden tickets and places. This doesn't.
    if (event._count.slots > 0) {
      throw new BadRequestException('Please book this event on the Tavaro website');
    }

    const now = new Date();
    if (now < event.salesStartAt || now > event.salesEndAt) {
      throw new BadRequestException('Ticket sales are not open');
    }

    const ticketTypes = new Map(event.ticketTypes.map((row) => [row.id, row]));
    for (const item of merged) {
      const ticketType = ticketTypes.get(item.ticketTypeId);
      if (!ticketType) {
        throw new BadRequestException('Ticket type does not belong to this event');
      }
      if (
        item.quantity < ticketType.minPerOrder ||
        item.quantity > ticketType.maxPerOrder
      ) {
        throw new BadRequestException(
          `Quantity for ${ticketType.name} must be between ${ticketType.minPerOrder} and ${ticketType.maxPerOrder}`,
        );
      }
      if (
        ticketType.salesStartAt &&
        now < ticketType.salesStartAt
      ) {
        throw new BadRequestException('Ticket sales are not open');
      }
      if (ticketType.salesEndAt && now > ticketType.salesEndAt) {
        throw new BadRequestException('Ticket sales are not open');
      }
    }

    const priced = priceLines(
      merged.map((item) => ({
        ticketTypeId: item.ticketTypeId,
        quantity: item.quantity,
        unitPriceMinor: ticketTypes.get(item.ticketTypeId)!.priceMinor,
      })),
    );
    const expiresAt = new Date(Date.now() + this.holdTtlSeconds * 1000);

    const created = await this.prisma.$transaction(async (tx) => {
      const locked = await this.inventory.lockInventories(
        tx,
        merged.map((item) => item.ticketTypeId),
      );
      const lockedByType = new Map(
        locked.map((row) => [row.ticketTypeId, row]),
      );

      for (const item of merged) {
        const inventory = lockedByType.get(item.ticketTypeId);
        if (!inventory) {
          throw new NotFoundException('Ticket inventory not found');
        }
        const available =
          inventory.totalQuantity -
          inventory.reservedQuantity -
          inventory.soldQuantity;
        if (item.quantity > available) {
          throw new ConflictException('Not enough tickets available');
        }
        await this.inventory.reserve(tx, inventory, item.quantity);
      }

      const booking = await tx.booking.create({
        data: {
          userId: user.id,
          eventId: event.id,
          status: 'RESERVED',
          currency: event.ticketTypes[0]?.currency ?? 'INR',
          subtotalMinor: priced.subtotalMinor,
          discountMinor: 0,
          totalMinor: priced.totalMinor,
          idempotencyKey: scopedKey,
          expiresAt,
          items: {
            create: priced.items.map((item) => ({
              ticketTypeId: item.ticketTypeId,
              quantity: item.quantity,
              unitPriceMinor: item.unitPriceMinor,
              totalMinor: item.totalMinor,
            })),
          },
        },
      });

      for (const item of merged) {
        const inventory = lockedByType.get(item.ticketTypeId)!;
        await tx.inventoryReservation.create({
          data: {
            inventoryId: inventory.id,
            ticketTypeId: item.ticketTypeId,
            bookingId: booking.id,
            userId: user.id,
            quantity: item.quantity,
            status: 'HELD',
            expiresAt,
            idempotencyKey: `${scopedKey}:${item.ticketTypeId}`,
          },
        });
      }

      if (dto.couponCode) {
        const redeemed = await this.coupons.redeemInTransaction(tx, {
          userId: user.id,
          bookingId: booking.id,
          eventId: event.id,
          organizerId: event.organizerId,
          code: dto.couponCode,
          subtotalMinor: priced.subtotalMinor,
        });
        await tx.booking.update({
          where: { id: booking.id },
          data: {
            couponId: redeemed.couponId,
            discountMinor: redeemed.discountMinor,
            totalMinor: redeemed.totalMinor,
          },
        });
      }

      return tx.booking.findUniqueOrThrow({
        where: { id: booking.id },
        include: BOOKING_INCLUDE,
      });
    });

    return this.toBooking(created);
  }

  private async expireBooking(bookingId: string): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      await this.lockBooking(tx, bookingId);
      const current = await tx.booking.findUnique({
        where: { id: bookingId },
        include: { reservations: true },
      });
      if (
        !current ||
        !HOLD_STATUSES.includes(current.status) ||
        !current.expiresAt ||
        current.expiresAt.getTime() > Date.now()
      ) {
        return false;
      }

      await this.releaseHeldInventory(tx, current.reservations, 'EXPIRED');
      await this.coupons.releaseForBooking(tx, current.id);
      await tx.booking.update({
        where: { id: current.id },
        data: { status: 'EXPIRED' },
      });
      return true;
    });
  }

  private async releaseHeldInventory(
    tx: Prisma.TransactionClient,
    reservations: {
      id: string;
      inventoryId: string;
      quantity: number;
      status: string;
    }[],
    nextStatus: 'RELEASED' | 'EXPIRED',
  ) {
    const inventoryIds = [
      ...new Set(reservations.map((row) => row.inventoryId)),
    ].sort();
    for (const inventoryId of inventoryIds) {
      await tx.$queryRaw`
        SELECT id FROM ticket_inventories WHERE id = ${inventoryId}::uuid FOR UPDATE
      `;
    }

    for (const reservation of reservations) {
      if (reservation.status !== 'HELD') {
        continue;
      }
      await this.inventory.release(tx, reservation.inventoryId, reservation.quantity);
      await tx.inventoryReservation.update({
        where: { id: reservation.id },
        data: { status: nextStatus, releasedAt: new Date() },
      });
    }
  }

  private async guestSlotFits(
    tx: Prisma.TransactionClient,
    bookingId: string,
    slotId: string,
  ): Promise<boolean> {
    await tx.$queryRaw`SELECT id FROM event_slots WHERE id = ${slotId}::uuid FOR UPDATE`;
    const slot = await tx.eventSlot.findUnique({
      where: { id: slotId },
      include: { event: { include: { ticketTypes: true } } },
    });
    if (!slot || slot.event.status === 'CANCELLED' || slot.startsAt.getTime() <= Date.now()) {
      return false;
    }
    const booking = await tx.booking.findUniqueOrThrow({ where: { id: bookingId }, select: { extras: true, items: true } });
    const settings = slot.event.settings as { addons?: { id: string; quantity: number }[] } | null;
    return fits(
      (await usageOf(tx, [slotId], bookingId))(slotId),
      slot.capacity,
      slot.event.ticketTypes,
      booking.items.map((item) => ({ id: item.ticketTypeId, count: item.quantity, admits: item.admits })),
      Array.isArray(booking.extras) ? (booking.extras as { id: string; count: number }[]) : [],
      settings?.addons ?? [],
    );
  }

  private async lockBooking(
    tx: Prisma.TransactionClient,
    bookingId: string,
  ): Promise<void> {
    await tx.$queryRaw`
      SELECT id FROM bookings WHERE id = ${bookingId}::uuid FOR UPDATE
    `;
  }

  private mergeItems(items: { ticketTypeId: string; quantity: number }[]) {
    const merged = new Map<string, number>();
    for (const item of items) {
      merged.set(
        item.ticketTypeId,
        (merged.get(item.ticketTypeId) ?? 0) + item.quantity,
      );
    }
    return [...merged.entries()].map(([ticketTypeId, quantity]) => ({
      ticketTypeId,
      quantity,
    }));
  }

  private assertSameRequest(
    booking: {
      eventId: string;
      items: { ticketTypeId: string; quantity: number }[];
      coupon?: { code: string } | null;
    },
    dto: CreateBookingDto,
  ) {
    const existing = bookingFingerprint(
      booking.eventId,
      booking.items.map((item) => ({
        ticketTypeId: item.ticketTypeId,
        quantity: item.quantity,
      })),
      booking.coupon?.code,
    );
    const incoming = bookingFingerprint(
      dto.eventId,
      this.mergeItems(dto.items),
      dto.couponCode,
    );
    if (existing !== incoming) {
      throw new ConflictException(
        'Idempotency-Key was already used with a different request',
      );
    }
  }

  private toBooking(booking: {
    id: string;
    eventId: string;
    status: string;
    currency: string;
    subtotalMinor: number;
    discountMinor: number;
    totalMinor: number;
    expiresAt: Date | null;
    confirmedAt: Date | null;
    cancelledAt: Date | null;
    createdAt: Date;
    coupon?: { code: string } | null;
    items: {
      id: string;
      ticketTypeId: string;
      quantity: number;
      unitPriceMinor: number;
      totalMinor: number;
    }[];
    event: { id: string; title: string; slug: string; startsAt: Date };
  }) {
    return {
      id: booking.id,
      eventId: booking.eventId,
      status: booking.status,
      currency: booking.currency,
      subtotalMinor: booking.subtotalMinor,
      discountMinor: booking.discountMinor,
      totalMinor: booking.totalMinor,
      couponCode: booking.coupon?.code ?? null,
      expiresAt: booking.expiresAt,
      confirmedAt: booking.confirmedAt,
      cancelledAt: booking.cancelledAt,
      createdAt: booking.createdAt,
      event: booking.event,
      items: booking.items.map((item) => ({
        id: item.id,
        ticketTypeId: item.ticketTypeId,
        quantity: item.quantity,
        unitPriceMinor: item.unitPriceMinor,
        totalMinor: item.totalMinor,
      })),
    };
  }

  private async waitForIdempotentBooking(scopedKey: string) {
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const booking = await this.prisma.booking.findUnique({
        where: { idempotencyKey: scopedKey },
        include: BOOKING_INCLUDE,
      });
      if (booking) {
        return booking;
      }
      await new Promise((resolve) => {
        setTimeout(resolve, 30);
      });
    }
    return null;
  }

  private async acquireLock(key: string): Promise<boolean> {
    try {
      const result = await this.redis.set(key, '1', 'EX', 15, 'NX');
      return result === 'OK';
    } catch {
      return false;
    }
  }

  private async releaseLock(key: string): Promise<void> {
    try {
      await this.redis.del(key);
    } catch {
      // Unique constraints still protect duplicate bookings.
    }
  }

  private isUniqueViolation(error: unknown): boolean {
    return (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      (error as { code?: string }).code === 'P2002'
    );
  }
}
