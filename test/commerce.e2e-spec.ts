import type { INestApplication } from '@nestjs/common';
import { WsAdapter } from '@nestjs/platform-ws';
import { Test, type TestingModule } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { AppModule } from '../src/app.module.js';
import { configureApp } from '../src/app.setup.js';
import { MailOutboxService } from '../src/auth/mail-outbox.service.js';
import { BookingsService } from '../src/bookings/bookings.service.js';
import { NotificationsService } from '../src/notifications/notifications.service.js';
import { checkoutSignature } from '../src/payments/razorpay.signatures.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { ensureOrganizerCatalog } from './e2e-catalog.js';

const PASSWORD = process.env.SEED_USER_PASSWORD ?? 'DevPassword123!';
const KEY_SECRET =
  process.env.RAZORPAY_KEY_SECRET ?? 'mock-razorpay-key-secret-32chars!!';

describe('Coupons, refunds, settlements, and notifications (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let mail: MailOutboxService;
  let notifications: NotificationsService;
  let customerToken: string;
  let secondCustomerToken: string;
  let organizerToken: string;
  let adminToken: string;
  let gateToken: string;
  let organizerId: string;
  let eventId: string;
  let ticketTypeId: string;
  let secondCustomerEmail: string;
  const createdCouponIds: string[] = [];
  const createdSettlementIds: string[] = [];

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication({ rawBody: true });
    configureApp(app);
    app.useWebSocketAdapter(new WsAdapter(app));
    await app.init();
    prisma = app.get(PrismaService);
    mail = app.get(MailOutboxService);
    notifications = app.get(NotificationsService);

    customerToken = await login('customer@booking.local');
    organizerToken = await login('organizer@booking.local');
    adminToken = await login('admin@booking.local');
    gateToken = await login('gate@booking.local');

    secondCustomerEmail = `phase7-second-${Date.now()}@example.com`;
    await request(app.getHttpServer())
      .post('/api/v1/auth/register')
      .send({
        email: secondCustomerEmail,
        password: PASSWORD,
        firstName: 'Second',
        lastName: 'Customer',
      })
      .expect(201);
    const verification = mail.latestFor(
      secondCustomerEmail,
      'EMAIL_VERIFICATION',
    );
    await request(app.getHttpServer())
      .post('/api/v1/auth/verify-email')
      .send({ token: verification?.token })
      .expect(200);
    secondCustomerToken = await login(secondCustomerEmail);

    const organizer = await prisma.organizer.findUniqueOrThrow({
      where: { slug: 'navedhana-live' },
    });
    organizerId = organizer.id;
    const { venue, category } = await ensureOrganizerCatalog(
      prisma,
      organizerId,
    );
    const event = await prisma.event.create({
      data: {
        organizerId,
        venueId: venue.id,
        categoryId: category.id,
        title: 'Phase7 Commerce Night',
        slug: `phase7-commerce-${Date.now()}`,
        status: 'PUBLISHED',
        startsAt: new Date('2027-11-01T13:30:00.000Z'),
        endsAt: new Date('2027-11-01T16:30:00.000Z'),
        salesStartAt: new Date('2026-12-01T00:00:00.000Z'),
        salesEndAt: new Date('2027-11-01T12:00:00.000Z'),
        publishedAt: new Date(),
      },
    });
    eventId = event.id;
    const ticketType = await prisma.ticketType.create({
      data: {
        eventId,
        name: 'Commerce GA',
        priceMinor: 150000,
        maxPerOrder: 2,
      },
    });
    ticketTypeId = ticketType.id;
    await prisma.ticketInventory.create({
      data: { ticketTypeId, totalQuantity: 40 },
    });
  });

  afterAll(async () => {
    if (eventId) {
      const bookingIds = (
        await prisma.booking.findMany({
          where: { eventId },
          select: { id: true },
        })
      ).map((row) => row.id);
      if (createdSettlementIds.length > 0) {
        await prisma.reconciliationRecord.deleteMany({
          where: { settlementId: { in: createdSettlementIds } },
        });
        await prisma.settlementLine.deleteMany({
          where: { settlementId: { in: createdSettlementIds } },
        });
        await prisma.settlement.deleteMany({
          where: { id: { in: createdSettlementIds } },
        });
      }
      if (bookingIds.length > 0) {
        await prisma.checkIn.deleteMany({
          where: { ticket: { bookingId: { in: bookingIds } } },
        });
        await prisma.ticket.deleteMany({
          where: { bookingId: { in: bookingIds } },
        });
        const refundIds = (
          await prisma.refund.findMany({
            where: { bookingId: { in: bookingIds } },
            select: { id: true },
          })
        ).map((row) => row.id);
        if (refundIds.length > 0) {
          await prisma.reconciliationRecord.deleteMany({
            where: { refundId: { in: refundIds } },
          });
        }
        await prisma.refund.deleteMany({
          where: { bookingId: { in: bookingIds } },
        });
        await prisma.payment.deleteMany({
          where: { bookingId: { in: bookingIds } },
        });
        await prisma.couponRedemption.deleteMany({
          where: { bookingId: { in: bookingIds } },
        });
        await prisma.inventoryReservation.deleteMany({
          where: { bookingId: { in: bookingIds } },
        });
        await prisma.booking.deleteMany({ where: { id: { in: bookingIds } } });
      }
      await prisma.coupon.deleteMany({
        where: { id: { in: createdCouponIds } },
      });
      await prisma.ticketInventory.deleteMany({
        where: { ticketType: { eventId } },
      });
      await prisma.ticketType.deleteMany({ where: { eventId } });
      await prisma.event.deleteMany({ where: { id: eventId } });
    }
    if (secondCustomerEmail) {
      const second = await prisma.user.findUnique({
        where: { email: secondCustomerEmail },
      });
      if (second) {
        await prisma.notification.deleteMany({ where: { userId: second.id } });
        await prisma.user.deleteMany({ where: { id: second.id } });
      }
    }
    await app.close();
  });

  async function login(email: string) {
    const response = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .send({ email, password: PASSWORD })
      .expect(200);
    return response.body.data.accessToken as string;
  }

  async function createCoupon(body: Record<string, unknown>) {
    const created = await request(app.getHttpServer())
      .post(`/api/v1/organizers/${organizerId}/coupons`)
      .set('Authorization', `Bearer ${organizerToken}`)
      .send({
        eventId,
        startsAt: '2026-12-01T00:00:00.000Z',
        expiresAt: '2027-11-01T12:00:00.000Z',
        ...body,
      })
      .expect(201);
    createdCouponIds.push(created.body.data.id as string);
    return created.body.data as { id: string; code: string };
  }

  async function reserve(
    token: string,
    couponCode?: string,
    quantity = 1,
  ) {
    const response = await request(app.getHttpServer())
      .post('/api/v1/bookings')
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', `phase7-${Date.now()}-${Math.random()}`)
      .send({
        eventId,
        couponCode,
        items: [{ ticketTypeId, quantity }],
      });
    return response;
  }

  async function pay(token: string, bookingId: string) {
    const order = await request(app.getHttpServer())
      .post(`/api/v1/bookings/${bookingId}/payments`)
      .set('Authorization', `Bearer ${token}`)
      .expect(201);
    const paymentId = `pay_ok_${order.body.data.providerOrderId}`;
    await request(app.getHttpServer())
      .post('/api/v1/payments/verify')
      .set('Authorization', `Bearer ${token}`)
      .send({
        razorpay_order_id: order.body.data.providerOrderId,
        razorpay_payment_id: paymentId,
        razorpay_signature: checkoutSignature(
          order.body.data.providerOrderId,
          paymentId,
          KEY_SECRET,
        ),
      })
      .expect(200);
    return order.body.data as { paymentId: string; amountMinor: number };
  }

  async function waitFor<T>(
    fn: () => Promise<T | null | undefined | false>,
    timeoutMs = 8000,
  ): Promise<T> {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
      const value = await fn();
      if (value) {
        return value;
      }
      await new Promise((resolve) => {
        setTimeout(resolve, 50);
      });
    }
    throw new Error('Timed out waiting for condition');
  }

  it('validates a coupon and applies the discount on booking', async () => {
    const coupon = await createCoupon({
      code: `SAVE10${Date.now()}`,
      discountType: 'PERCENTAGE',
      discountValue: 10,
      maxDiscountMinor: 20000,
      minOrderMinor: 100000,
      usageLimit: 5,
      perUserLimit: 1,
    });

    const quote = await request(app.getHttpServer())
      .post('/api/v1/coupons/validate')
      .set('Authorization', `Bearer ${customerToken}`)
      .send({
        eventId,
        code: coupon.code,
        items: [{ ticketTypeId, quantity: 1 }],
      })
      .expect(200);
    expect(quote.body.data.discountMinor).toBe(15000);
    expect(quote.body.data.totalMinor).toBe(135000);

    const booking = await reserve(customerToken, coupon.code);
    expect(booking.status).toBe(201);
    expect(booking.body.data.discountMinor).toBe(15000);
    expect(booking.body.data.totalMinor).toBe(135000);
    expect(booking.body.data.couponCode).toBe(coupon.code);

    await request(app.getHttpServer())
      .post(`/api/v1/bookings/${booking.body.data.id}/cancel`)
      .set('Authorization', `Bearer ${customerToken}`)
      .expect(200);
    const released = await prisma.coupon.findUniqueOrThrow({
      where: { id: coupon.id },
    });
    expect(released.usedCount).toBe(0);
  });

  it('allows only one concurrent redemption when the usage limit is 1', async () => {
    const coupon = await createCoupon({
      code: `ONCE${Date.now()}`,
      discountType: 'FIXED',
      discountValue: 10000,
      usageLimit: 1,
      perUserLimit: 1,
    });

    const [first, second] = await Promise.all([
      reserve(customerToken, coupon.code),
      reserve(secondCustomerToken, coupon.code),
    ]);
    const statuses = [first.status, second.status].sort((a, b) => a - b);
    expect(statuses).toEqual([201, 409]);

    const stored = await prisma.coupon.findUniqueOrThrow({
      where: { id: coupon.id },
    });
    expect(stored.usedCount).toBe(1);

    const winner = first.status === 201 ? first : second;
    const winnerToken =
      first.status === 201 ? customerToken : secondCustomerToken;
    await request(app.getHttpServer())
      .post(`/api/v1/bookings/${winner.body.data.id}/cancel`)
      .set('Authorization', `Bearer ${winnerToken}`)
      .expect(200);
  });

  it('partially refunds a paid booking, then refunds the remainder', async () => {
    const booking = await reserve(customerToken, undefined, 2);
    expect(booking.status).toBe(201);
    const paid = await pay(customerToken, booking.body.data.id);
    expect(paid.amountMinor).toBe(300000);

    const partial = await request(app.getHttpServer())
      .post(`/api/v1/bookings/${booking.body.data.id}/refunds`)
      .set('Authorization', `Bearer ${organizerToken}`)
      .send({ amountMinor: 50000, reason: 'partial goodwill' })
      .expect(201);
    expect(partial.body.data.amountMinor).toBe(50000);
    expect(partial.body.data.status).toBe('PROCESSED');

    const afterPartial = await prisma.payment.findFirstOrThrow({
      where: { bookingId: booking.body.data.id },
    });
    expect(afterPartial.status).toBe('PARTIALLY_REFUNDED');
    const stillConfirmed = await prisma.booking.findUniqueOrThrow({
      where: { id: booking.body.data.id },
    });
    expect(stillConfirmed.status).toBe('CONFIRMED');

    const history = await request(app.getHttpServer())
      .get(`/api/v1/bookings/${booking.body.data.id}/refunds`)
      .set('Authorization', `Bearer ${customerToken}`)
      .expect(200);
    expect(history.body.data).toHaveLength(1);

    await request(app.getHttpServer())
      .post(`/api/v1/bookings/${booking.body.data.id}/refunds`)
      .set('Authorization', `Bearer ${organizerToken}`)
      .send({ reason: 'remaining balance' })
      .expect(201);

    const payment = await prisma.payment.findFirstOrThrow({
      where: { bookingId: booking.body.data.id },
    });
    expect(payment.status).toBe('REFUNDED');
    const refunded = await prisma.booking.findUniqueOrThrow({
      where: { id: booking.body.data.id },
    });
    expect(refunded.status).toBe('REFUNDED');

    const records = await prisma.reconciliationRecord.findMany({
      where: { paymentId: payment.id },
    });
    expect(records.map((row) => row.kind).sort()).toEqual([
      'REFUND_FULL',
      'REFUND_PARTIAL',
    ]);
  });

  it('rejects a refund after a ticket has been checked in', async () => {
    const booking = await reserve(customerToken);
    expect(booking.status).toBe(201);
    await pay(customerToken, booking.body.data.id);

    const tickets = await request(app.getHttpServer())
      .get('/api/v1/tickets')
      .set('Authorization', `Bearer ${customerToken}`)
      .expect(200);
    const ticket = tickets.body.data.items.find(
      (row: { bookingId: string }) => row.bookingId === booking.body.data.id,
    );
    const detail = await request(app.getHttpServer())
      .get(`/api/v1/tickets/${ticket.id}`)
      .set('Authorization', `Bearer ${customerToken}`)
      .expect(200);

    await request(app.getHttpServer())
      .post('/api/v1/check-in/scan')
      .set('Authorization', `Bearer ${gateToken}`)
      .send({ token: detail.body.data.qrPayload, eventId })
      .expect(200);

    await request(app.getHttpServer())
      .post(`/api/v1/bookings/${booking.body.data.id}/refunds`)
      .set('Authorization', `Bearer ${organizerToken}`)
      .send({ reason: 'too late' })
      .expect(400);
  });

  it('creates a settlement with commission and refuses a duplicate payout of the same bookings', async () => {
    const booking = await reserve(customerToken);
    expect(booking.status).toBe(201);
    await pay(customerToken, booking.body.data.id);

    const periodStart = new Date(Date.now() - 60_000).toISOString();
    const periodEnd = new Date(Date.now() + 60_000).toISOString();
    const created = await request(app.getHttpServer())
      .post(`/api/v1/organizers/${organizerId}/settlements`)
      .set('Authorization', `Bearer ${organizerToken}`)
      .send({ periodStart, periodEnd })
      .expect(201);
    createdSettlementIds.push(created.body.data.id as string);

    const line = created.body.data.lines.find(
      (row: { bookingId: string }) => row.bookingId === booking.body.data.id,
    );
    expect(line).toBeDefined();
    expect(line.grossMinor).toBe(150000);
    expect(line.commissionMinor).toBe(15000);
    expect(line.netMinor).toBe(135000);
    expect(created.body.data.reconciliations.length).toBeGreaterThan(0);

    const duplicate = await request(app.getHttpServer())
      .post(`/api/v1/organizers/${organizerId}/settlements`)
      .set('Authorization', `Bearer ${organizerToken}`)
      .send({ periodStart, periodEnd })
      .expect(201);
    createdSettlementIds.push(duplicate.body.data.id as string);
    expect(
      duplicate.body.data.lines.some(
        (row: { bookingId: string }) => row.bookingId === booking.body.data.id,
      ),
    ).toBe(false);

    await request(app.getHttpServer())
      .post(
        `/api/v1/organizers/${organizerId}/settlements/${created.body.data.id}/pay`,
      )
      .set('Authorization', `Bearer ${organizerToken}`)
      .expect(403); // Tavaro pays, so the organizer can't say it did
    await request(app.getHttpServer())
      .post(
        `/api/v1/organizers/${organizerId}/settlements/${created.body.data.id}/pay`,
      )
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(201);

    // Refunded after the payout: the next one is that much less, once.
    await request(app.getHttpServer())
      .post(`/api/v1/admin/bookings/${booking.body.data.id}/refunds`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ amountMinor: 50000 })
      .expect(201);
    const next = async () => {
      const { body } = await request(app.getHttpServer())
        .post(`/api/v1/organizers/${organizerId}/settlements`)
        .set('Authorization', `Bearer ${organizerToken}`)
        .send({ periodStart, periodEnd })
        .expect(201);
      createdSettlementIds.push(body.data.id as string);
      return body.data.lines.filter((row: { bookingId: string }) => row.bookingId === booking.body.data.id);
    };
    expect(await next()).toMatchObject([{ adjustment: true, grossMinor: 0, refundMinor: 50000, commissionMinor: -5000, netMinor: -45000 }]);
    expect(await next()).toEqual([]);
  });

  it('sends confirmation once and lets admins inspect and retry a failed job', async () => {
    const booking = await reserve(customerToken);
    expect(booking.status).toBe(201);
    await pay(customerToken, booking.body.data.id);

    await waitFor(async () => {
      const count = await prisma.notification.count({
        where: {
          type: 'booking.confirmed',
          dedupeKey: `booking-confirmed:${booking.body.data.id}`,
        },
      });
      return count === 1 ? count : null;
    });

    await app.get(BookingsService).confirmPaid(booking.body.data.id);
    const confirmedCount = await prisma.notification.count({
      where: { dedupeKey: `booking-confirmed:${booking.body.data.id}` },
    });
    expect(confirmedCount).toBe(1);

    const customer = await prisma.user.findUniqueOrThrow({
      where: { email: 'customer@booking.local' },
    });
    const failed = await notifications.enqueue({
      userId: customer.id,
      type: 'booking.confirmed',
      dedupeKey: `phase7-fail-${Date.now()}`,
      payload: { bookingId: booking.body.data.id },
      forceFail: true,
      attempts: 1,
    });

    const failedJob = await waitFor(async () => {
      const listed = await request(app.getHttpServer())
        .get('/api/v1/admin/jobs/failed')
        .set('Authorization', `Bearer ${adminToken}`)
        .expect(200);
      return (
        listed.body.data.find(
          (job: { data?: { notificationId?: string } }) =>
            job.data?.notificationId === failed.id,
        ) ?? null
      );
    });

    await request(app.getHttpServer())
      .get('/api/v1/admin/jobs/failed')
      .set('Authorization', `Bearer ${customerToken}`)
      .expect(403);

    await request(app.getHttpServer())
      .post(`/api/v1/admin/jobs/${failedJob.id}/retry`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);

    await waitFor(async () => {
      const row = await prisma.notification.findUnique({
        where: { id: failed.id },
      });
      return row?.status === 'SENT' ? row : null;
    });
  });
});
