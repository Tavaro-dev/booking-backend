import type { INestApplication } from '@nestjs/common';
import { WsAdapter } from '@nestjs/platform-ws';
import { Test, type TestingModule } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { AppModule } from '../src/app.module.js';
import { configureApp } from '../src/app.setup.js';
import { BookingsService } from '../src/bookings/bookings.service.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import {
  checkoutSignature,
  hmacSha256Hex,
} from '../src/payments/razorpay.signatures.js';
import { ConsistencyMonitor } from '../src/metrics/consistency.monitor.js';
import { PaymentsService } from '../src/payments/payments.service.js';
import { TicketsService } from '../src/tickets/tickets.service.js';
import { ensureOrganizerCatalog } from './e2e-catalog.js';

const PASSWORD = process.env.SEED_USER_PASSWORD ?? 'DevPassword123!';
const KEY_SECRET =
  process.env.RAZORPAY_KEY_SECRET ?? 'mock-razorpay-key-secret-32chars!!';
const WEBHOOK_SECRET =
  process.env.RAZORPAY_WEBHOOK_SECRET ?? 'mock-razorpay-webhook-secret-32';

describe('Payments (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let bookings: BookingsService;
  let customerToken: string;
  let eventId: string;
  let datedEventId: string;
  let ticketTypeId: string;
  let priceMinor: number;

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication({ rawBody: true });
    configureApp(app);
    app.useWebSocketAdapter(new WsAdapter(app));
    await app.init();
    prisma = app.get(PrismaService);
    bookings = app.get(BookingsService);

    const login = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .send({ email: 'customer@booking.local', password: PASSWORD })
      .expect(200);
    customerToken = login.body.data.accessToken as string;

    const organizer = await prisma.organizer.findUniqueOrThrow({
      where: { slug: 'navedhana-live' },
    });
    const { venue, category } = await ensureOrganizerCatalog(
      prisma,
      organizer.id,
    );
    const event = await prisma.event.create({
      data: {
        organizerId: organizer.id,
        venueId: venue.id,
        categoryId: category.id,
        title: 'Phase5 Payment Drop',
        slug: `phase5-payments-${Date.now()}`,
        status: 'PUBLISHED',
        startsAt: new Date('2027-09-01T13:30:00.000Z'),
        endsAt: new Date('2027-09-01T16:30:00.000Z'),
        salesStartAt: new Date('2026-12-01T00:00:00.000Z'),
        salesEndAt: new Date('2027-09-01T12:00:00.000Z'),
        publishedAt: new Date(),
      },
    });
    eventId = event.id;
    const { id: _, settings: __, ...copy } = event;
    datedEventId = (await prisma.event.create({ data: { ...copy, slug: `${event.slug}-dated` } })).id;
    const ticketType = await prisma.ticketType.create({
      data: {
        eventId,
        name: 'Payment GA',
        priceMinor: 125000,
        maxPerOrder: 2,
      },
    });
    ticketTypeId = ticketType.id;
    priceMinor = ticketType.priceMinor;
    await prisma.ticketInventory.create({
      data: { ticketTypeId, totalQuantity: 20 },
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
      if (bookingIds.length > 0) {
        await prisma.checkIn.deleteMany({
          where: { ticket: { bookingId: { in: bookingIds } } },
        });
        await prisma.ticket.deleteMany({
          where: { bookingId: { in: bookingIds } },
        });
        await prisma.refund.deleteMany({
          where: { bookingId: { in: bookingIds } },
        });
        await prisma.payment.deleteMany({
          where: { bookingId: { in: bookingIds } },
        });
        await prisma.inventoryReservation.deleteMany({
          where: { bookingId: { in: bookingIds } },
        });
        await prisma.booking.deleteMany({ where: { id: { in: bookingIds } } });
      }
      await prisma.ticketInventory.deleteMany({
        where: { ticketType: { eventId } },
      });
      await prisma.ticketType.deleteMany({ where: { eventId } });
      await prisma.event.deleteMany({ where: { id: { in: [eventId, datedEventId] } } });
    }
    await prisma.paymentWebhookEvent.deleteMany({
      where: { providerEventId: { startsWith: 'phase5-' } },
    });
    await app.close();
  });

  async function createBooking() {
    // Bookings like these are only made for events without dates, so the dates of earlier tests move away.
    await prisma.eventSlot.updateMany({ where: { eventId }, data: { eventId: datedEventId } });
    const created = await request(app.getHttpServer())
      .post('/api/v1/bookings')
      .set('Authorization', `Bearer ${customerToken}`)
      .set('Idempotency-Key', `phase5-${Date.now()}-${Math.random()}`)
      .send({
        eventId,
        items: [{ ticketTypeId, quantity: 1 }],
      })
      .expect(201);
    return created.body.data as { id: string; totalMinor: number };
  }

  async function createOrder(bookingId: string) {
    const order = await request(app.getHttpServer())
      .post(`/api/v1/bookings/${bookingId}/payments`)
      .set('Authorization', `Bearer ${customerToken}`)
      .expect(201);
    expect(order.body.data.amountMinor).toBe(priceMinor);
    return order.body.data as {
      paymentId: string;
      providerOrderId: string;
      amountMinor: number;
    };
  }

  function signedWebhook(body: unknown, eventId: string) {
    const raw = JSON.stringify(body);
    return {
      raw,
      signature: hmacSha256Hex(WEBHOOK_SECRET, raw),
      eventId,
    };
  }

  it('creates an order from the booking total and confirms only after a verified capture', async () => {
    const booking = await createBooking();
    const order = await createOrder(booking.id);
    const paymentId = `pay_ok_${order.providerOrderId}`;

    await request(app.getHttpServer())
      .post('/api/v1/payments/verify')
      .set('Authorization', `Bearer ${customerToken}`)
      .send({
        razorpay_order_id: order.providerOrderId,
        razorpay_payment_id: paymentId,
        razorpay_signature: 'forged',
        success: true,
      })
      .expect(400);

    const verified = await request(app.getHttpServer())
      .post('/api/v1/payments/verify')
      .set('Authorization', `Bearer ${customerToken}`)
      .send({
        razorpay_order_id: order.providerOrderId,
        razorpay_payment_id: paymentId,
        razorpay_signature: checkoutSignature(
          order.providerOrderId,
          paymentId,
          KEY_SECRET,
        ),
      })
      .expect(200);

    expect(verified.body.data.status).toBe('CAPTURED');

    const confirmed = await request(app.getHttpServer())
      .get(`/api/v1/bookings/${booking.id}`)
      .set('Authorization', `Bearer ${customerToken}`)
      .expect(200);
    expect(confirmed.body.data.status).toBe('CONFIRMED');

    const inventory = await prisma.ticketInventory.findUniqueOrThrow({
      where: { ticketTypeId },
    });
    expect(inventory.soldQuantity).toBeGreaterThan(0);
  });

  it('marks a booking payment as failed without confirming it', async () => {
    const booking = await createBooking();
    const order = await createOrder(booking.id);
    const paymentId = `pay_fail_${order.providerOrderId}`;

    const verified = await request(app.getHttpServer())
      .post('/api/v1/payments/verify')
      .set('Authorization', `Bearer ${customerToken}`)
      .send({
        razorpay_order_id: order.providerOrderId,
        razorpay_payment_id: paymentId,
        razorpay_signature: checkoutSignature(
          order.providerOrderId,
          paymentId,
          KEY_SECRET,
        ),
      })
      .expect(200);

    expect(verified.body.data.status).toBe('FAILED');
    const failed = await prisma.booking.findUniqueOrThrow({
      where: { id: booking.id },
    });
    expect(failed.status).toBe('PAYMENT_FAILED');
  });

  it('rejects invalid webhook signatures and treats duplicate webhooks as idempotent', async () => {
    const booking = await createBooking();
    const order = await createOrder(booking.id);
    const paymentId = `pay_ok_${order.providerOrderId}`;
    const payload = {
      event: 'payment.captured',
      payload: {
        payment: {
          entity: {
            id: paymentId,
            order_id: order.providerOrderId,
            amount: priceMinor,
            currency: 'INR',
            status: 'captured',
          },
        },
      },
    };
    const signed = signedWebhook(payload, `phase5-dup-${booking.id}`);

    await request(app.getHttpServer())
      .post('/api/v1/payments/webhooks/razorpay')
      .set('Content-Type', 'application/json')
      .set('X-Razorpay-Signature', 'invalid')
      .set('X-Razorpay-Event-Id', signed.eventId)
      .send(signed.raw)
      .expect(400);

    const first = await request(app.getHttpServer())
      .post('/api/v1/payments/webhooks/razorpay')
      .set('Content-Type', 'application/json')
      .set('X-Razorpay-Signature', signed.signature)
      .set('X-Razorpay-Event-Id', signed.eventId)
      .send(signed.raw)
      .expect(200);
    expect(first.body.data.duplicate).toBe(false);

    const second = await request(app.getHttpServer())
      .post('/api/v1/payments/webhooks/razorpay')
      .set('Content-Type', 'application/json')
      .set('X-Razorpay-Signature', signed.signature)
      .set('X-Razorpay-Event-Id', signed.eventId)
      .send(signed.raw)
      .expect(200);
    expect(second.body.data.duplicate).toBe(true);

    const confirmed = await prisma.booking.findUniqueOrThrow({
      where: { id: booking.id },
    });
    expect(confirmed.status).toBe('CONFIRMED');
  });

  it('accepts a delayed webhook after checkout verification without double-confirming', async () => {
    const booking = await createBooking();
    const order = await createOrder(booking.id);
    const paymentId = `pay_ok_${order.providerOrderId}`;

    await request(app.getHttpServer())
      .post('/api/v1/payments/verify')
      .set('Authorization', `Bearer ${customerToken}`)
      .send({
        razorpay_order_id: order.providerOrderId,
        razorpay_payment_id: paymentId,
        razorpay_signature: checkoutSignature(
          order.providerOrderId,
          paymentId,
          KEY_SECRET,
        ),
      })
      .expect(200);

    const before = await prisma.ticketInventory.findUniqueOrThrow({
      where: { ticketTypeId },
    });
    const payload = {
      event: 'payment.captured',
      payload: {
        payment: {
          entity: {
            id: paymentId,
            order_id: order.providerOrderId,
            amount: priceMinor,
            currency: 'INR',
            status: 'captured',
          },
        },
      },
    };
    const signed = signedWebhook(payload, `phase5-delay-${booking.id}`);
    await request(app.getHttpServer())
      .post('/api/v1/payments/webhooks/razorpay')
      .set('Content-Type', 'application/json')
      .set('X-Razorpay-Signature', signed.signature)
      .set('X-Razorpay-Event-Id', signed.eventId)
      .send(signed.raw)
      .expect(200);

    const after = await prisma.ticketInventory.findUniqueOrThrow({
      where: { ticketTypeId },
    });
    expect(after.soldQuantity).toBe(before.soldQuantity);
    const confirmed = await prisma.booking.findUniqueOrThrow({
      where: { id: booking.id },
    });
    expect(confirmed.status).toBe('CONFIRMED');
  });

  /** A guest's booking on a slot, closed because their time to pay ran out. */
  async function lateGuest(slot: { capacity?: number; startsAt?: Date } = {}) {
    const booking = await createBooking();
    const order = await createOrder(booking.id);
    const { id: slotId } = await prisma.eventSlot.create({
      data: {
        eventId,
        startsAt:
          slot.startsAt ?? new Date(Date.UTC(2027, 8, 1) + Math.floor(Math.random() * 1e9)),
        capacity: slot.capacity ?? 1,
      },
    });
    await prisma.booking.update({
      where: { id: booking.id },
      data: {
        slotId,
        tokenHash: `phase5-late-${booking.id}`,
        expiresAt: new Date(Date.now() - 60_000),
      },
    });
    await bookings.expireDue();
    const paid = async (key: string) => {
      const signed = signedWebhook(
        {
          event: 'payment.captured',
          payload: {
            payment: {
              entity: {
                id: `pay_ok_${order.providerOrderId}`,
                order_id: order.providerOrderId,
                amount: priceMinor,
                currency: 'INR',
              },
            },
          },
        },
        `phase5-late-${key}-${booking.id}`,
      );
      await request(app.getHttpServer())
        .post('/api/v1/payments/webhooks/razorpay')
        .set('Content-Type', 'application/json')
        .set('X-Razorpay-Signature', signed.signature)
        .set('X-Razorpay-Event-Id', signed.eventId)
        .send(signed.raw)
        .expect(200);
      const row = await prisma.booking.findUniqueOrThrow({
        where: { id: booking.id },
        include: { tickets: true, refunds: true },
      });
      return { status: row.status, tickets: row.tickets.length, refunds: row.refunds.length };
    };
    return { id: booking.id, slotId, paid };
  }

  it('gives a guest who paid late their tickets while there is room', async () => {
    const late = await lateGuest();
    const closed = await prisma.booking.findUniqueOrThrow({ where: { id: late.id } });
    expect(closed.status).toBe('EXPIRED');
    expect(await late.paid('one')).toEqual({ status: 'CONFIRMED', tickets: 1, refunds: 0 });
  });

  it('refunds a late guest when it is full, and never books them after that', async () => {
    const late = await lateGuest({ capacity: 0 });
    const refunded = { status: 'REFUNDED', tickets: 0, refunds: 1 };
    expect(await late.paid('one')).toEqual(refunded);
    await prisma.eventSlot.update({ where: { id: late.slotId }, data: { capacity: 5 } });
    expect(await late.paid('two')).toEqual(refunded);

    // refused in one step, so a second message can't book it before the refund is made
    const next = await lateGuest({ capacity: 0 });
    expect(await bookings.confirmPaid(next.id)).toBe('unpayable');
    await prisma.eventSlot.update({ where: { id: next.slotId }, data: { capacity: 5 } });
    expect(await bookings.confirmPaid(next.id)).toBe('unpayable');
  });

  it('refunds a late guest once the event has started', async () => {
    const late = await lateGuest({ startsAt: new Date(Date.now() - 1000) });
    expect(await late.paid('one')).toEqual({ status: 'REFUNDED', tickets: 0, refunds: 1 });
  });

  it('refunds a late guest when their section is full', async () => {
    const other = await createBooking();
    const late = await lateGuest({ capacity: 5 });
    await prisma.booking.update({
      where: { id: other.id },
      data: { slotId: late.slotId, status: 'CONFIRMED' },
    });
    const where = { id: ticketTypeId };
    await prisma.ticketType.update({ where, data: { rules: { section: 'Lawn', places: 1 } } });
    const got = await late.paid('one');
    await prisma.ticketType.update({ where, data: { rules: {} } });
    expect(got).toEqual({ status: 'REFUNDED', tickets: 0, refunds: 1 });
  });

  it('makes each ticket once when two payment messages are handled together', async () => {
    const booking = await createBooking();
    await bookings.confirm(booking.id);
    const where = { bookingId: booking.id };
    await prisma.ticket.deleteMany({ where });

    const tickets = app.get(TicketsService);
    await Promise.all(
      Array.from({ length: 5 }, () => tickets.issueForBooking(booking.id)),
    );

    expect(await prisma.ticket.count({ where })).toBe(1);
  });

  it('gives no tickets while the bank has only agreed, then all of them once the money is captured', async () => {
    const booking = await createBooking();
    const order = await createOrder(booking.id);
    const say = async (event: string) => {
      const signed = signedWebhook(
        {
          event,
          payload: {
            payment: {
              entity: {
                id: `pay_ok_${order.providerOrderId}`,
                order_id: order.providerOrderId,
                amount: priceMinor,
                currency: 'INR',
              },
            },
          },
        },
        `phase5-${event}-${booking.id}`,
      );
      await request(app.getHttpServer())
        .post('/api/v1/payments/webhooks/razorpay')
        .set('Content-Type', 'application/json')
        .set('X-Razorpay-Signature', signed.signature)
        .set('X-Razorpay-Event-Id', signed.eventId)
        .send(signed.raw)
        .expect(200);
      return prisma.ticket.count({ where: { bookingId: booking.id } });
    };

    expect(await say('payment.authorized')).toBe(0);
    expect(await say('payment.captured')).toBe(1);
  });

  it('takes the money once when two of the team mark a booking paid together', async () => {
    const booking = await createBooking();
    await prisma.booking.update({
      where: { id: booking.id },
      data: { tokenHash: `phase5-${booking.id}` },
    });
    const payments = app.get(PaymentsService);

    await Promise.all(
      Array.from({ length: 4 }, () => payments.confirmStaffPaid(booking.id, 'cash')),
    );

    const where = { bookingId: booking.id };
    expect(await prisma.payment.count({ where })).toBe(1);
    expect(await prisma.ticket.count({ where })).toBe(1);
  });

  it('refuses a second ticket with the same number, and reports a booking with too few', async () => {
    const booking = await createBooking();
    await bookings.confirm(booking.id);
    const { id: _id, tokenHash: _hash, ...ticket } =
      await prisma.ticket.findFirstOrThrow({ where: { bookingId: booking.id } });
    await expect(
      prisma.ticket.create({ data: { ...ticket, tokenHash: `phase5-${booking.id}` } }),
    ).rejects.toMatchObject({ code: 'P2002' });

    const monitor = app.get(ConsistencyMonitor);
    await prisma.payment.create({
      data: {
        bookingId: booking.id,
        providerOrderId: `phase5-${booking.id}`,
        amountMinor: priceMinor,
        currency: 'INR',
        status: 'CAPTURED',
      },
    });
    await prisma.booking.update({
      where: { id: booking.id },
      data: { confirmedAt: new Date(Date.now() - 120_000) },
    });
    const before = await monitor.scan();
    await prisma.ticket.deleteMany({ where: { bookingId: booking.id } });
    expect(await monitor.scan()).toBe(before + 1);
  });

  it('refunds a capture that arrives after the booking hold expires', async () => {
    const booking = await createBooking();
    const order = await createOrder(booking.id);
    await prisma.booking.update({
      where: { id: booking.id },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    await prisma.inventoryReservation.updateMany({
      where: { bookingId: booking.id },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    await bookings.expireDue();

    const paymentId = `pay_ok_${order.providerOrderId}`;
    const payload = {
      event: 'payment.captured',
      payload: {
        payment: {
          entity: {
            id: paymentId,
            order_id: order.providerOrderId,
            amount: priceMinor,
            currency: 'INR',
            status: 'captured',
          },
        },
      },
    };
    const signed = signedWebhook(payload, `phase5-expired-${booking.id}`);
    await request(app.getHttpServer())
      .post('/api/v1/payments/webhooks/razorpay')
      .set('Content-Type', 'application/json')
      .set('X-Razorpay-Signature', signed.signature)
      .set('X-Razorpay-Event-Id', signed.eventId)
      .send(signed.raw)
      .expect(200);

    const expired = await prisma.booking.findUniqueOrThrow({
      where: { id: booking.id },
    });
    expect(expired.status).toBe('EXPIRED');

    const payment = await prisma.payment.findUniqueOrThrow({
      where: { id: order.paymentId },
      include: { refunds: true },
    });
    expect(payment.status).toBe('REFUNDED');
    expect(payment.refunds.length).toBeGreaterThan(0);
  });
});
