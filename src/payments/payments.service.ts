import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { isUUID } from 'class-validator';
import type { Redis } from 'ioredis';
import { Prisma } from '../generated/prisma/client.js';
import { REDIS } from '../infrastructure/redis/redis.constants.js';
import { PrismaService } from '../prisma/prisma.service.js';
import type { AuthUser } from '../auth/types/auth-user.js';
import { BookingsService } from '../bookings/bookings.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import type { CreateRefundDto } from './dto/create-refund.dto.js';
import type { VerifyPaymentDto } from './dto/verify-payment.dto.js';
import {
  PAYMENT_GATEWAY,
  type GatewayRefund,
  type PaymentGateway,
} from './payment-gateway.js';
import {
  verifyCheckoutSignature,
  verifyWebhookSignature,
} from './razorpay.signatures.js';

type WebhookPayload = {
  event?: string;
  payload?: {
    payment?: { entity?: RazorpayPaymentEntity };
    refund?: { entity?: RazorpayRefundEntity };
  };
};

type RazorpayPaymentEntity = {
  id?: string;
  order_id?: string;
  amount?: number;
  currency?: string;
  status?: string;
  error_code?: string;
  error_description?: string;
};

type RazorpayRefundEntity = {
  id?: string;
  payment_id?: string;
  amount?: number;
  status?: string;
  /** What we sent along. Razorpay gives an empty list when there is nothing. */
  notes?: { refundId?: unknown };
};

/** Marks the refunds sent by themselves, which are also the ones tried again. */
export const AUTOMATIC_REFUND = 'Payment captured after the booking hold ended';
/** How long a second request waits for the first to open an order. Under the lock's own 15 seconds. */
const ORDER_WAIT_MS = 10_000;
const FAILED_MAIL_DELAY_MS = 5 * 60_000;
const REFUND_RETRY_AFTER_MS = 5 * 60_000;
/** Longer than a request to Razorpay can take, so a refund without an answer by then is no longer on its way there. */
const REFUND_ANSWER_MS = 30_000;
/** A payment that is not settled yet, and so can still fail. */
const UNSETTLED = ['CREATED', 'PENDING', 'AUTHORIZED', 'FAILED'] as const;

@Injectable()
export class PaymentsService {
  private readonly logger = new Logger(PaymentsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly bookings: BookingsService,
    private readonly config: ConfigService,
    @Inject(PAYMENT_GATEWAY) private readonly gateway: PaymentGateway,
    @Inject(REDIS) private readonly redis: Redis,
    private readonly notifications: NotificationsService,
  ) {}

  async createOrder(user: AuthUser, bookingId: string) {
    const booking = await this.requireOwnBooking(user, bookingId);
    await this.bookings.getMine(user, bookingId);

    const current = await this.prisma.booking.findFirst({
      where: { id: booking.id, userId: user.id },
    });
    if (!current) {
      throw new NotFoundException('Booking not found');
    }
    if (current.status === 'CONFIRMED') {
      throw new ConflictException('Booking is already paid');
    }
    if (
      current.status !== 'RESERVED' &&
      current.status !== 'PAYMENT_PENDING' &&
      current.status !== 'PAYMENT_FAILED'
    ) {
      throw new BadRequestException('Booking cannot accept payment');
    }
    if (current.expiresAt && current.expiresAt.getTime() <= Date.now()) {
      throw new ConflictException('Booking hold has expired');
    }

    return this.openOrder(current, current.id);
  }

  async createGuestOrder(bookingId: string) {
    const current = await this.prisma.booking.findFirst({
      where: { id: bookingId, tokenHash: { not: null } },
    });
    if (!current) {
      throw new NotFoundException('Booking not found');
    }
    if (current.status === 'CONFIRMED') {
      throw new ConflictException('Booking is already paid');
    }
    if (
      current.status !== 'RESERVED' &&
      current.status !== 'PAYMENT_PENDING' &&
      current.status !== 'PAYMENT_FAILED'
    ) {
      throw new BadRequestException('Booking cannot accept payment');
    }
    if (current.expiresAt && current.expiresAt.getTime() <= Date.now()) {
      throw new ConflictException('Booking hold has expired');
    }

    return this.openOrder(current, current.code ?? current.id);
  }

  /** One Razorpay order per booking at a time: a second request waits for the first, then gets the same order. */
  private async openOrder(
    booking: { id: string; totalMinor: number; currency: string },
    receipt: string,
  ) {
    const lockKey = `payment:order:${booking.id}`;
    const giveUp = Date.now() + ORDER_WAIT_MS;
    while (!(await this.acquireLock(lockKey))) {
      if (Date.now() > giveUp) {
        throw new ConflictException('The payment is still being opened. Please try again in a moment.');
      }
      await new Promise((resolve) => {
        setTimeout(resolve, 100);
      });
    }
    try {
      const openPayment = await this.prisma.payment.findFirst({
        where: {
          bookingId: booking.id,
          status: { in: ['CREATED', 'PENDING', 'AUTHORIZED'] },
        },
        orderBy: { createdAt: 'desc' },
      });
      if (openPayment) {
        await this.bookings.markPaymentPending(booking.id);
        return this.toCheckout(openPayment, booking.totalMinor, booking.currency);
      }

      const order = await this.gateway.createOrder({
        amountMinor: booking.totalMinor,
        currency: booking.currency,
        receipt,
        bookingId: booking.id,
      });

      const payment = await this.prisma.payment.create({
        data: {
          bookingId: booking.id,
          providerOrderId: order.id,
          amountMinor: booking.totalMinor,
          currency: booking.currency,
          status: 'CREATED',
        },
      });
      await this.bookings.markPaymentPending(booking.id);
      return this.toCheckout(payment, booking.totalMinor, booking.currency);
    } finally {
      await this.releaseLock(lockKey);
    }
  }

  async verifyGuestCheckout(
    bookingId: string,
    dto: {
      razorpay_order_id: string;
      razorpay_payment_id: string;
      razorpay_signature: string;
    },
  ) {
    const payment = await this.prisma.payment.findUnique({
      where: { providerOrderId: dto.razorpay_order_id },
      include: { booking: true },
    });
    if (!payment || payment.bookingId !== bookingId || !payment.booking.tokenHash) {
      throw new NotFoundException('Payment not found');
    }

    const valid = verifyCheckoutSignature({
      orderId: payment.providerOrderId,
      paymentId: dto.razorpay_payment_id,
      signature: dto.razorpay_signature,
      keySecret: this.config.getOrThrow<string>('RAZORPAY_KEY_SECRET'),
    });
    if (!valid) {
      throw new BadRequestException('Invalid payment signature');
    }

    const providerPayment = await this.gateway.fetchPayment(
      dto.razorpay_payment_id,
    );
    if (providerPayment.orderId !== payment.providerOrderId) {
      throw new BadRequestException('Payment does not match this order');
    }

    if (providerPayment.status === 'failed') {
      await this.failPayment(payment.id, 'PAYMENT_FAILED', 'Payment failed');
      return;
    }
    if (providerPayment.status !== 'captured') {
      throw new ConflictException('Payment is not complete');
    }
    if (
      providerPayment.amountMinor !== payment.amountMinor ||
      providerPayment.currency !== payment.currency
    ) {
      throw new ConflictException('Payment amount does not match the booking');
    }

    await this.capturePayment(payment.id, providerPayment.id);
  }

  async captureGuestTest(bookingId: string) {
    const checkout = await this.createGuestOrder(bookingId);
    await this.capturePayment(
      checkout.paymentId,
      `pay_ok_${checkout.providerOrderId}`,
    );
  }

  /** Staff collected the money themselves. Confirms the hold and keeps it out of Razorpay payouts. */
  async confirmStaffPaid(bookingId: string, paidBy: string | null = null) {
    const current = await this.prisma.booking.findFirst({
      where: { id: bookingId, tokenHash: { not: null } },
    });
    if (!current) {
      throw new NotFoundException('Booking not found');
    }
    if (current.status === 'CONFIRMED') {
      return;
    }
    if (
      current.status !== 'RESERVED' &&
      current.status !== 'PAYMENT_PENDING' &&
      current.status !== 'PAYMENT_FAILED'
    ) {
      throw new BadRequestException('This booking can no longer be marked as paid');
    }
    if (current.expiresAt && current.expiresAt.getTime() <= Date.now()) {
      throw new ConflictException('The time to pay has run out');
    }
    const existing = await this.prisma.payment.findFirst({
      where: { bookingId: current.id, provider: 'OFFLINE', status: 'CAPTURED' },
    });
    if (!existing && current.feeMinor > 0) {
      // Held with the online payment fee in it. The team has the money itself, so that fee isn't owed.
      const { count } = await this.prisma.booking.updateMany({
        where: { id: current.id, status: current.status, feeMinor: current.feeMinor },
        data: { feeMinor: 0, totalMinor: { decrement: current.feeMinor } },
      });
      if (!count) throw new ConflictException('This booking has just changed. Please refresh the page.');
      current.totalMinor -= current.feeMinor;
    }
    if (!existing) {
      await this.prisma.payment.create({
        data: {
          bookingId: current.id,
          provider: 'OFFLINE',
          providerOrderId: `offline_${current.id}`,
          providerPaymentId: `offline_${current.id}`,
          paidBy,
          amountMinor: current.totalMinor,
          currency: current.currency,
          status: 'CAPTURED',
          paidAt: new Date(),
        },
      }).catch((error: unknown) => {
        if (!this.isUniqueViolation(error)) throw error; // someone else on the team pressed it at the same moment
      });
    }
    const result = await this.bookings.confirmPaid(current.id);
    if (result === 'unpayable') {
      throw new ConflictException('Booking cannot be confirmed');
    }
  }

  async resendGuestTickets(bookingId: string) {
    const booking = await this.prisma.booking.findUnique({
      where: { id: bookingId },
    });
    if (!booking || booking.status !== 'CONFIRMED') {
      throw new BadRequestException('Tickets can be sent once the booking is paid.');
    }
    await this.notifications.enqueueBooking(booking, {
      type: 'tickets.delivered',
      dedupeKey: `tickets-delivered:${booking.id}:${Date.now()}`,
      payload: { bookingId: booking.id },
    });
  }

  /** Confirms a guest booking that comes to nothing, without opening a payment. */
  async confirmGuestFree(bookingId: string) {
    const current = await this.prisma.booking.findFirst({
      where: { id: bookingId, tokenHash: { not: null } },
    });
    if (!current) {
      throw new NotFoundException('Booking not found');
    }
    if (current.totalMinor !== 0) {
      throw new BadRequestException('This booking still needs a payment');
    }
    if (current.status === 'CONFIRMED') {
      return;
    }
    const existing = await this.prisma.payment.findFirst({
      where: { bookingId: current.id, providerOrderId: `free_${current.id}` },
    });
    if (!existing) {
      await this.prisma.payment.create({
        data: {
          bookingId: current.id,
          providerOrderId: `free_${current.id}`,
          providerPaymentId: `free_${current.id}`,
          amountMinor: 0,
          currency: current.currency,
          status: 'CAPTURED',
          paidAt: new Date(),
        },
      });
    }
    const result = await this.bookings.confirmPaid(current.id);
    if (result === 'unpayable') {
      throw new ConflictException('Booking cannot be confirmed');
    }
  }

  async verifyCheckout(user: AuthUser, dto: VerifyPaymentDto) {
    const payment = await this.prisma.payment.findUnique({
      where: { providerOrderId: dto.razorpay_order_id },
      include: { booking: true },
    });
    if (!payment || payment.booking.userId !== user.id) {
      throw new NotFoundException('Payment not found');
    }

    const valid = verifyCheckoutSignature({
      orderId: payment.providerOrderId,
      paymentId: dto.razorpay_payment_id,
      signature: dto.razorpay_signature,
      keySecret: this.config.getOrThrow<string>('RAZORPAY_KEY_SECRET'),
    });
    if (!valid) {
      throw new BadRequestException('Invalid payment signature');
    }

    const providerPayment = await this.gateway.fetchPayment(
      dto.razorpay_payment_id,
    );
    if (providerPayment.orderId !== payment.providerOrderId) {
      throw new BadRequestException('Payment does not match this order');
    }

    if (providerPayment.status === 'failed') {
      await this.failPayment(payment.id, 'PAYMENT_FAILED', 'Payment failed');
      return this.getPayment(user, payment.id);
    }
    if (providerPayment.status !== 'captured') {
      throw new ConflictException('Payment is not complete');
    }
    if (
      providerPayment.amountMinor !== payment.amountMinor ||
      providerPayment.currency !== payment.currency
    ) {
      throw new ConflictException('Payment amount does not match the booking');
    }

    await this.capturePayment(payment.id, providerPayment.id);
    return this.getPayment(user, payment.id);
  }

  async listForBooking(user: AuthUser, bookingId: string) {
    await this.requireOwnBooking(user, bookingId);
    const payments = await this.prisma.payment.findMany({
      where: { bookingId },
      include: { refunds: true },
      orderBy: { createdAt: 'desc' },
    });
    return payments.map((payment) => this.toPayment(payment));
  }

  async getPayment(user: AuthUser, paymentId: string) {
    const payment = await this.prisma.payment.findUnique({
      where: { id: paymentId },
      include: { booking: true, refunds: true },
    });
    if (!payment || payment.booking.userId !== user.id) {
      throw new NotFoundException('Payment not found');
    }
    return this.toPayment(payment);
  }

  async listRefunds(user: AuthUser, bookingId: string) {
    await this.requireOwnBooking(user, bookingId);
    const refunds = await this.prisma.refund.findMany({
      where: { bookingId },
      orderBy: { createdAt: 'desc' },
    });
    return refunds.map((refund) => this.toRefund(refund));
  }

  async refundBooking(user: AuthUser, bookingId: string, dto: CreateRefundDto) {
    const admin = user.roles.includes('ADMIN') || user.roles.includes('SUPER_ADMIN');
    const isStaff =
      admin ||
      user.roles.includes('ORGANIZER') ||
      user.roles.includes('ORGANIZER_STAFF');
    if (!isStaff) {
      throw new BadRequestException('Refunds are handled by the organizer');
    }
    const booking = await this.prisma.booking.findFirst({
      where: { id: bookingId, ...(admin ? {} : { event: { organizerId: { in: user.organizerIds } } }) },
    });
    if (!booking) {
      throw new NotFoundException('Booking not found');
    }
    return this.refundLoadedBooking(booking, bookingId, dto);
  }

  /** Sends back what a called-off booking still owes, through Razorpay. */
  refundDue(bookingId: string) {
    return this.refundLoadedBooking({ status: 'REFUND_DUE' }, bookingId, { reason: 'Booking cancelled' });
  }

  async refundBookingAsAdmin(bookingId: string, dto: CreateRefundDto) {
    const booking = await this.prisma.booking.findUnique({
      where: { id: bookingId },
    });
    if (!booking) {
      throw new NotFoundException('Booking not found');
    }
    return this.refundLoadedBooking(booking, bookingId, dto);
  }

  private async refundLoadedBooking(
    booking: { status: string },
    bookingId: string,
    dto: CreateRefundDto,
  ) {
    if (!['CONFIRMED', 'REFUND_DUE', 'REFUNDED'].includes(booking.status)) {
      throw new BadRequestException('Only paid bookings can be refunded');
    }

    const checkedIn = await this.prisma.ticket.count({
      where: { bookingId, status: 'CHECKED_IN' },
    });
    if (checkedIn > 0) {
      throw new BadRequestException('Checked-in tickets cannot be refunded');
    }

    const payment = await this.prisma.payment.findFirst({
      where: {
        bookingId,
        status: { in: ['CAPTURED', 'PARTIALLY_REFUNDED', 'REFUNDED'] },
      },
      orderBy: { createdAt: 'desc' },
      include: { refunds: true },
    });
    if (!payment) {
      throw new NotFoundException('Captured payment not found');
    }
    if (payment.provider === 'OFFLINE') {
      throw new BadRequestException('This was paid to you directly. Return the money yourself, then mark the booking as refunded.');
    }
    if (booking.status === 'REFUNDED' || payment.status === 'REFUNDED') {
      const existing = payment.refunds[0];
      if (existing) {
        return this.toRefund(existing);
      }
    }
    if (!payment.providerPaymentId) {
      throw new ConflictException('Payment cannot be refunded');
    }

    const refund = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`
        SELECT id FROM payments WHERE id = ${payment.id}::uuid FOR UPDATE
      `;
      const current = await tx.payment.findUniqueOrThrow({
        where: { id: payment.id },
        include: { refunds: { orderBy: { createdAt: 'desc' } } },
      });
      // One Razorpay never answered about is finished first. A new one next to it could pay twice.
      const unanswered = current.refunds.find((row) => row.status === 'PENDING' && !row.providerRefundId);
      if (unanswered) {
        if (Date.now() - unanswered.updatedAt.getTime() < REFUND_ANSWER_MS) {
          throw new ConflictException('A refund of this payment is being sent. Please look again in a minute.');
        }
        if (dto.amountMinor && dto.amountMinor !== unanswered.amountMinor) {
          throw new ConflictException(
            `An earlier refund of ₹${(unanswered.amountMinor / 100).toLocaleString('en-IN')} was not finished. Send that amount again first.`,
          );
        }
        return tx.refund.update({ where: { id: unanswered.id }, data: { updatedAt: new Date() } });
      }
      const reserved = current.refunds
        .filter((row) =>
          ['PENDING', 'PROCESSING', 'PROCESSED'].includes(row.status),
        )
        .reduce((sum, row) => sum + row.amountMinor, 0);
      const remaining = current.amountMinor - reserved;
      if (remaining <= 0) {
        const existing = current.refunds[0];
        if (existing) {
          return existing;
        }
        throw new ConflictException('Payment has already been refunded');
      }

      const amountMinor = dto.amountMinor ?? remaining;
      if (amountMinor > remaining) {
        throw new BadRequestException(
          'Refund amount exceeds the remaining balance',
        );
      }

      return tx.refund.create({
        data: {
          paymentId: current.id,
          bookingId,
          amountMinor,
          currency: current.currency,
          status: 'PENDING',
          reason: dto.reason,
        },
      });
    });

    if (refund.providerRefundId || refund.status !== 'PENDING') {
      return this.toRefund(refund);
    }

    const again = refund.updatedAt.getTime() - refund.createdAt.getTime() >= REFUND_ANSWER_MS;
    const providerRefund =
      (again ? await this.gateway.findRefund(payment.providerPaymentId, refund.id) : undefined) ??
      (await this.gateway.refundPayment({
        paymentId: payment.providerPaymentId,
        amountMinor: refund.amountMinor,
        refundId: refund.id,
      }));
    const latest = await this.prisma.refund.findUniqueOrThrow({
      where: { id: await this.saveSent(refund.id, providerRefund) },
    });
    return this.toRefund(latest);
  }

  async handleWebhook(input: {
    rawBody: Buffer | undefined;
    signature: string | undefined;
    eventId: string | undefined;
  }) {
    if (!input.rawBody || !input.signature) {
      throw new BadRequestException('Missing webhook signature');
    }

    const valid = verifyWebhookSignature({
      rawBody: input.rawBody,
      signature: input.signature,
      webhookSecret: this.config.getOrThrow<string>('RAZORPAY_WEBHOOK_SECRET'),
    });
    if (!valid) {
      throw new BadRequestException('Invalid webhook signature');
    }

    const payload = JSON.parse(input.rawBody.toString('utf8')) as WebhookPayload;
    const eventType = payload.event ?? 'unknown';
    const providerEventId =
      input.eventId?.trim() ||
      `${eventType}:${payload.payload?.payment?.entity?.id ?? payload.payload?.refund?.entity?.id ?? input.rawBody.toString('utf8')}`;

    try {
      await this.prisma.paymentWebhookEvent.create({
        data: {
          providerEventId,
          eventType,
          payload: payload as Prisma.InputJsonValue,
        },
      });
    } catch (error) {
      if (!this.isUniqueViolation(error)) {
        throw error;
      }
      // Razorpay sends a message again when we failed on it, so only a finished one is skipped.
      const seen = await this.prisma.paymentWebhookEvent.findUnique({
        where: { providerEventId },
      });
      if (seen?.processedAt) {
        return { received: true, duplicate: true };
      }
    }

    // "authorized" only means the bank agreed. The money is ours, and the tickets theirs, once it is captured.
    if (eventType === 'payment.captured') {
      await this.handlePaymentCaptured(payload.payload?.payment?.entity);
    } else if (eventType === 'payment.failed') {
      await this.handlePaymentFailed(payload.payload?.payment?.entity);
    } else if (
      eventType === 'refund.processed' ||
      eventType === 'refund.created' ||
      eventType === 'refund.failed'
    ) {
      await this.handleRefundEvent(payload.payload?.refund?.entity, eventType);
    }

    await this.prisma.paymentWebhookEvent.update({
      where: { providerEventId },
      data: { processedAt: new Date() },
    });

    return { received: true, duplicate: false };
  }

  private async handlePaymentCaptured(entity: RazorpayPaymentEntity | undefined) {
    if (!entity?.id || !entity.order_id) {
      return;
    }
    const payment = await this.prisma.payment.findUnique({
      where: { providerOrderId: entity.order_id },
    });
    if (!payment) {
      this.logger.error({ alert: 'payment_unknown_order', orderId: entity.order_id, providerPaymentId: entity.id, amountMinor: entity.amount });
      return;
    }
    if (
      typeof entity.amount === 'number' &&
      (entity.amount !== payment.amountMinor ||
        (entity.currency && entity.currency !== payment.currency))
    ) {
      await this.reportMismatch(payment, entity.id, entity.amount, entity.currency);
      return;
    }
    await this.capturePayment(payment.id, entity.id);
  }

  /** Money came in, but not what the booking costs. A person has to look, so it is written down once and shouted about. */
  private async reportMismatch(
    payment: { id: string; bookingId: string; amountMinor: number },
    providerPaymentId: string,
    amountMinor: number,
    currency?: string,
  ) {
    const row = { action: 'payment.mismatch', resourceType: 'payment', resourceId: payment.id };
    const metadata = { bookingId: payment.bookingId, providerPaymentId, expectedMinor: payment.amountMinor, amountMinor, currency };
    this.logger.error({ alert: 'payment_mismatch', paymentId: payment.id, ...metadata });
    if (!(await this.prisma.auditLog.count({ where: row }))) {
      await this.prisma.auditLog.create({ data: { ...row, metadata } });
    }
  }

  /**
   * Asks Razorpay about orders it never told us were paid, in case its message was lost. Only looks: nothing is charged.
   * Each order is asked about after 10 minutes, then less and less often for a day.
   */
  async findMissedPayments(): Promise<number> {
    const waiting = await this.prisma.$queryRaw<{ id: string; bookingId: string; orderId: string; amountMinor: number; currency: string }[]>`
      UPDATE payments SET updated_at = now() WHERE id IN (
        SELECT id FROM payments
        WHERE provider = 'RAZORPAY' AND status::text IN (${Prisma.join([...UNSETTLED])}) AND amount_minor > 0
          AND created_at > now() - interval '1 day'
          AND updated_at < now() - greatest(interval '10 minutes', (now() - created_at) / 3)
        ORDER BY updated_at LIMIT 50 FOR UPDATE SKIP LOCKED)
      RETURNING id, booking_id AS "bookingId", provider_order_id AS "orderId", amount_minor AS "amountMinor", currency`;
    let found = 0;
    for (const payment of waiting) {
      try {
        const paid = await this.gateway.findCaptured(payment.orderId);
        if (!paid) {
          continue;
        }
        if (paid.amountMinor !== payment.amountMinor || paid.currency !== payment.currency) {
          await this.reportMismatch(payment, paid.id, paid.amountMinor, paid.currency);
          continue;
        }
        await this.capturePayment(payment.id, paid.id);
        found += 1;
        this.logger.warn({ alert: 'payment_message_missed', paymentId: payment.id, bookingId: payment.bookingId });
      } catch (error) {
        this.logger.warn({ paymentId: payment.id, reason: error instanceof Error ? error.message : 'Payment check failed' });
      }
    }
    return found;
  }

  private async handlePaymentFailed(entity: RazorpayPaymentEntity | undefined) {
    if (!entity?.order_id) {
      return;
    }
    const payment = await this.prisma.payment.findUnique({
      where: { providerOrderId: entity.order_id },
    });
    if (!payment) {
      return;
    }
    await this.failPayment(
      payment.id,
      entity.error_code ?? 'PAYMENT_FAILED',
      entity.error_description ?? 'Payment failed',
      entity.id,
    );
  }

  private async handleRefundEvent(
    entity: RazorpayRefundEntity | undefined,
    eventType: string,
  ) {
    if (!entity?.id || !entity.payment_id) {
      return;
    }
    const payment = await this.prisma.payment.findUnique({
      where: { providerPaymentId: entity.payment_id },
    });
    if (!payment) {
      return;
    }
    // This message can come before Razorpay's answer to our own request, and then our row doesn't have its id yet.
    const ours = entity.notes?.refundId;
    if (typeof ours === 'string' && isUUID(ours) && !(await this.prisma.refund.count({ where: { providerRefundId: entity.id } }))) {
      await this.prisma.refund.updateMany({
        where: { id: ours, paymentId: payment.id, providerRefundId: null },
        data: { providerRefundId: entity.id },
      });
    }
    if (eventType === 'refund.failed') {
      // Ours are tried again (retryRefunds). One the team sent is owed again, so it goes back to them.
      await this.prisma.refund.updateMany({
        where: {
          providerRefundId: entity.id,
          status: { not: 'PROCESSED' },
          OR: [{ reason: null }, { reason: { not: AUTOMATIC_REFUND } }],
        },
        data: { status: 'FAILED' },
      });
      return;
    }

    const existing = await this.prisma.refund.findUnique({
      where: { providerRefundId: entity.id },
    });
    const refund =
      existing ??
      (await this.prisma.refund.create({
        data: {
          paymentId: payment.id,
          bookingId: payment.bookingId,
          amountMinor: entity.amount ?? payment.amountMinor,
          currency: payment.currency,
          providerRefundId: entity.id,
          status: eventType === 'refund.processed' ? 'PROCESSED' : 'PROCESSING',
          processedAt: eventType === 'refund.processed' ? new Date() : undefined,
        },
      }));

    if (eventType === 'refund.processed') {
      await this.prisma.refund.update({
        where: { id: refund.id },
        data: { status: 'PROCESSED', processedAt: new Date() },
      });
      await this.finalizeRefund(refund.id);
    }
  }

  private async capturePayment(paymentId: string, providerPaymentId: string) {
    const payment = await this.prisma.payment.findUniqueOrThrow({
      where: { id: paymentId },
    });

    if (
      payment.status === 'CAPTURED' ||
      payment.status === 'PARTIALLY_REFUNDED' ||
      payment.status === 'REFUNDED'
    ) {
      if (payment.status === 'CAPTURED') {
        await this.reconcileCapturedBooking(payment.bookingId, payment.id);
      }
      return;
    }

    try {
      await this.prisma.payment.update({
        where: { id: payment.id },
        data: {
          providerPaymentId,
          status: 'CAPTURED',
          paidAt: new Date(),
          failureCode: null,
          failureMessage: null,
        },
      });
    } catch (error) {
      if (!this.isUniqueViolation(error)) {
        throw error;
      }
      const existing = await this.prisma.payment.findUnique({
        where: { providerPaymentId },
      });
      if (!existing || existing.id !== payment.id) {
        throw new ConflictException('Payment ID is already associated');
      }
    }

    await this.prisma.auditLog.create({
      data: {
        action: 'payment.captured',
        resourceType: 'payment',
        resourceId: payment.id,
        metadata: { bookingId: payment.bookingId },
      },
    });
    await this.reconcileCapturedBooking(payment.bookingId, payment.id);
  }

  private async reconcileCapturedBooking(bookingId: string, paymentId: string) {
    const result = await this.bookings.confirmPaid(bookingId);
    if (result === 'unpayable') {
      const booking = await this.prisma.booking.findUnique({
        where: { id: bookingId },
      });
      if (booking?.tokenHash) {
        await this.prisma.booking.update({
          where: { id: bookingId },
          data: { status: 'REFUND_DUE' },
        });
      }
      await this.refundUnpayableCapture(bookingId, paymentId);
      return;
    }
    if (result === 'already_confirmed' && (await this.paidBefore(bookingId, paymentId))) {
      await this.refundUnpayableCapture(bookingId, paymentId);
      return;
    }
    const booking = await this.prisma.booking.findUnique({
      where: { id: bookingId },
    });
    if (booking) {
      await this.notifications.enqueueBooking(booking, {
        type: 'payment.captured',
        dedupeKey: `payment-captured:${paymentId}`,
        payload: { bookingId, paymentId },
      });
    }
  }

  /** Whether the booking was already paid some other way, so this online payment is one too many. */
  private async paidBefore(bookingId: string, paymentId: string) {
    const paid = await this.otherPayments(bookingId, paymentId);
    const mine = await this.prisma.payment.findUnique({ where: { id: paymentId } });
    // Of two online payments the earlier one stands, however often Razorpay repeats either message.
    return paid.some((other) => other.provider === 'OFFLINE' || (other.paidAt ?? 0) < (mine?.paidAt ?? 0));
  }

  /** Money the booking still holds from its other payments. */
  private otherPayments(bookingId: string, paymentId: string) {
    return this.prisma.payment.findMany({
      where: { bookingId, id: { not: paymentId }, status: { in: ['CAPTURED', 'PARTIALLY_REFUNDED'] } },
      select: { provider: true, paidAt: true },
    });
  }

  private async refundUnpayableCapture(bookingId: string, paymentId: string) {
    const payment = await this.prisma.payment.findUniqueOrThrow({
      where: { id: paymentId },
    });
    if (!payment.providerPaymentId || payment.status === 'REFUNDED') {
      return;
    }

    const existing = await this.prisma.refund.findFirst({
      where: { paymentId, status: { in: ['PENDING', 'PROCESSING', 'PROCESSED'] } },
    });
    if (existing) {
      if (existing.status === 'PROCESSED') {
        await this.prisma.payment.update({
          where: { id: paymentId },
          data: { status: 'REFUNDED' },
        });
      }
      return;
    }

    const refund = await this.prisma.refund.create({
      data: {
        paymentId,
        bookingId,
        amountMinor: payment.amountMinor,
        currency: payment.currency,
        status: 'PENDING',
        reason: AUTOMATIC_REFUND,
      },
    });
    const providerRefund = await this.gateway.refundPayment({
      paymentId: payment.providerPaymentId,
      amountMinor: payment.amountMinor,
      refundId: refund.id,
    });
    await this.saveSent(refund.id, providerRefund);
  }

  /** Writes down Razorpay's answer. Its message about the same refund may have come first, so nothing it said is undone. */
  private async saveSent(refundId: string, sent: GatewayRefund): Promise<string> {
    const processed = sent.status === 'processed';
    let id = refundId;
    try {
      if (processed) {
        await this.prisma.refund.update({
          where: { id },
          data: { providerRefundId: sent.id, status: 'PROCESSED', processedAt: new Date() },
        });
      } else {
        await this.prisma.refund.updateMany({
          where: { id, status: { not: 'PROCESSED' } },
          data: { providerRefundId: sent.id, status: 'PROCESSING' },
        });
      }
    } catch (error) {
      if (!this.isUniqueViolation(error)) {
        throw error;
      }
      // Its message was stored as a refund of its own. They are the same one, so only that row stays.
      id = await this.prisma.$transaction(async (tx) => {
        const ours = await tx.refund.delete({ where: { id: refundId } });
        const kept = await tx.refund.update({
          where: { providerRefundId: sent.id, paymentId: ours.paymentId },
          data: { reason: ours.reason, ...(processed && { status: 'PROCESSED', processedAt: new Date() }) },
        });
        return kept.id;
      });
    }
    if (processed) {
      await this.finalizeRefund(id);
    }
    return id;
  }

  /** Automatic refunds that didn't finish. Razorpay is asked first, so one that went through is never sent again. */
  async retryRefunds(): Promise<void> {
    const before = { lte: new Date(Date.now() - REFUND_RETRY_AFTER_MS) };
    const waiting = await this.prisma.refund.findMany({
      where: {
        reason: AUTOMATIC_REFUND,
        status: { in: ['PENDING', 'PROCESSING'] },
        updatedAt: before,
        payment: { status: 'CAPTURED', providerPaymentId: { not: null } },
      },
      include: { payment: { select: { providerPaymentId: true } } },
      orderBy: { updatedAt: 'asc' },
      take: 20,
    });

    for (const refund of waiting) {
      // Moves it to the back of the queue, and keeps a second server from taking it too.
      const taken = await this.prisma.refund.updateMany({
        where: { id: refund.id, updatedAt: before },
        data: { updatedAt: new Date() },
      });
      if (taken.count === 0) {
        continue;
      }
      try {
        const paymentId = refund.payment.providerPaymentId!;
        const sent =
          (await this.gateway.findRefund(paymentId)) ??
          (await this.gateway.refundPayment({
            paymentId,
            amountMinor: refund.amountMinor,
            refundId: refund.id,
          }));
        await this.saveSent(refund.id, sent);
      } catch (error) {
        this.logger.error({
          alert: 'refund_retry_failed',
          refundId: refund.id,
          reason: error instanceof Error ? error.message : 'Refund failed',
        });
      }
    }
  }

  private async failPayment(
    paymentId: string,
    failureCode: string,
    failureMessage: string,
    providerPaymentId?: string,
  ) {
    const payment = await this.prisma.payment.findUniqueOrThrow({
      where: { id: paymentId },
    });
    // Decided as it is written: money that arrived since the read above is never called failed.
    const failed = await this.prisma.payment.updateMany({
      where: { id: paymentId, status: { in: [...UNSETTLED] } },
      data: {
        status: 'FAILED',
        failureCode,
        failureMessage,
        providerPaymentId: providerPaymentId ?? payment.providerPaymentId,
      },
    });
    if (failed.count === 0) {
      return;
    }
    await this.bookings.markPaymentFailed(payment.bookingId);
    this.logger.error({
      alert: 'payment_failure',
      paymentId,
      bookingId: payment.bookingId,
      failureCode,
    });
    const booking = await this.prisma.booking.findUnique({
      where: { id: payment.bookingId },
    });
    if (booking) {
      await this.notifications.enqueueBooking(booking, {
        type: 'payment.failed',
        dedupeKey: `payment-failed:${payment.id}`,
        delayMs: FAILED_MAIL_DELAY_MS, // most people pay on their next try, and then it isn't sent
        payload: { bookingId: booking.id, paymentId: payment.id },
      });
    }
  }

  private async finalizeRefund(refundId: string) {
    const refund = await this.prisma.refund.findUniqueOrThrow({
      where: { id: refundId },
    });
    const payment = await this.prisma.payment.findUniqueOrThrow({
      where: { id: refund.paymentId },
      include: { refunds: true, booking: true },
    });
    const refundedMinor = payment.refunds
      .filter((row) => row.status === 'PROCESSED')
      .reduce((sum, row) => sum + row.amountMinor, 0);
    const fullyRefunded = refundedMinor >= payment.amountMinor;
    const existingRecord = await this.prisma.reconciliationRecord.findFirst({
      where: { refundId: refund.id },
    });
    if (existingRecord) {
      return;
    }

    // While another payment still stands, only the extra one was returned.
    if (fullyRefunded && !(await this.otherPayments(payment.bookingId, payment.id)).length) {
      if (payment.booking.status === 'CONFIRMED') {
        await this.bookings.refundConfirmed(payment.bookingId);
      } else {
        await this.prisma.booking.updateMany({
          where: { id: payment.bookingId, status: 'REFUND_DUE' },
          data: { status: 'REFUNDED' },
        });
      }
    }
    await this.prisma.payment.update({
      where: { id: payment.id },
      data: { status: fullyRefunded ? 'REFUNDED' : 'PARTIALLY_REFUNDED' },
    });
    // Razorpay's answer and its message can get here together. Only one of them writes the refund down.
    const first = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM refunds WHERE id = ${refund.id}::uuid FOR UPDATE`;
      if (await tx.reconciliationRecord.count({ where: { refundId: refund.id } })) {
        return false;
      }
      await tx.reconciliationRecord.create({
        data: {
          paymentId: payment.id,
          refundId: refund.id,
          kind: fullyRefunded ? 'REFUND_FULL' : 'REFUND_PARTIAL',
          amountMinor: refund.amountMinor,
        },
      });
      return true;
    });
    if (!first) {
      return;
    }
    await this.prisma.auditLog.create({
      data: {
        action: fullyRefunded ? 'payment.refunded' : 'payment.partially_refunded',
        resourceType: 'refund',
        resourceId: refund.id,
        metadata: {
          bookingId: payment.bookingId,
          paymentId: payment.id,
          amountMinor: refund.amountMinor,
        },
      },
    });
    if (payment.booking.status === 'REFUNDED') {
      return; // the team marked it as refunded, which already told the customer
    }
    await this.notifications.enqueueBooking(payment.booking, {
      type: 'refund.updated',
      dedupeKey: `refund-updated:${refund.id}`,
      payload: {
        bookingId: payment.bookingId,
        refundId: refund.id,
        amountMinor: refund.amountMinor,
        fullyRefunded,
      },
    });
  }

  private async requireOwnBooking(user: AuthUser, bookingId: string) {
    const booking = await this.prisma.booking.findFirst({
      where: { id: bookingId, userId: user.id },
    });
    if (!booking) {
      throw new NotFoundException('Booking not found');
    }
    return booking;
  }

  private toCheckout(
    payment: {
      id: string;
      providerOrderId: string;
      amountMinor: number;
      currency: string;
      status: string;
    },
    amountMinor: number,
    currency: string,
  ) {
    return {
      paymentId: payment.id,
      provider: 'RAZORPAY',
      providerOrderId: payment.providerOrderId,
      amountMinor,
      currency,
      status: payment.status,
      keyId: this.config.getOrThrow<string>('RAZORPAY_KEY_ID'),
    };
  }

  private toPayment(payment: {
    id: string;
    bookingId: string;
    provider: string;
    providerOrderId: string;
    providerPaymentId: string | null;
    amountMinor: number;
    currency: string;
    status: string;
    failureCode: string | null;
    failureMessage: string | null;
    paidAt: Date | null;
    createdAt: Date;
    refunds?: {
      id: string;
      amountMinor: number;
      currency: string;
      status: string;
      reason: string | null;
      providerRefundId: string | null;
      processedAt: Date | null;
      createdAt: Date;
    }[];
  }) {
    return {
      id: payment.id,
      bookingId: payment.bookingId,
      provider: payment.provider,
      providerOrderId: payment.providerOrderId,
      providerPaymentId: payment.providerPaymentId,
      amountMinor: payment.amountMinor,
      currency: payment.currency,
      status: payment.status,
      failureCode: payment.failureCode,
      failureMessage: payment.failureMessage,
      paidAt: payment.paidAt,
      createdAt: payment.createdAt,
      refunds: (payment.refunds ?? []).map((refund) => this.toRefund(refund)),
    };
  }

  private toRefund(refund: {
    id: string;
    amountMinor: number;
    currency: string;
    status: string;
    reason: string | null;
    providerRefundId: string | null;
    processedAt: Date | null;
    createdAt: Date;
  }) {
    return {
      id: refund.id,
      amountMinor: refund.amountMinor,
      currency: refund.currency,
      status: refund.status,
      reason: refund.reason,
      providerRefundId: refund.providerRefundId,
      processedAt: refund.processedAt,
      createdAt: refund.createdAt,
    };
  }

  private async acquireLock(key: string): Promise<boolean> {
    try {
      const result = await this.redis.set(key, '1', 'EX', 15, 'NX');
      return result === 'OK';
    } catch {
      return true;
    }
  }

  private async releaseLock(key: string): Promise<void> {
    try {
      await this.redis.del(key);
    } catch {
      // Order uniqueness still depends on booking state and stored payment rows.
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
