import type { INestApplication } from '@nestjs/common';
import { WsAdapter } from '@nestjs/platform-ws';
import { Test, type TestingModule } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { AppModule } from '../src/app.module.js';
import { configureApp } from '../src/app.setup.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { checkoutSignature } from '../src/payments/razorpay.signatures.js';
import { ensureOrganizerCatalog } from './e2e-catalog.js';

const PASSWORD = process.env.SEED_USER_PASSWORD ?? 'DevPassword123!';
const KEY_SECRET =
  process.env.RAZORPAY_KEY_SECRET ?? 'mock-razorpay-key-secret-32chars!!';

describe('Tickets and check-in (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let customerToken: string;
  let organizerToken: string;
  let gateToken: string;
  let eventId: string;
  let otherEventId: string;
  let otherOrganizerId: string;
  let ticketTypeId: string;

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication({ rawBody: true });
    configureApp(app);
    app.useWebSocketAdapter(new WsAdapter(app));
    await app.init();
    prisma = app.get(PrismaService);

    customerToken = await login('customer@booking.local');
    organizerToken = await login('organizer@booking.local');
    gateToken = await login('gate@booking.local');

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
        title: 'Phase6 Ticket Night',
        slug: `phase6-tickets-${Date.now()}`,
        status: 'PUBLISHED',
        startsAt: new Date('2027-10-01T13:30:00.000Z'),
        endsAt: new Date('2027-10-01T16:30:00.000Z'),
        salesStartAt: new Date('2026-12-01T00:00:00.000Z'),
        salesEndAt: new Date('2027-10-01T12:00:00.000Z'),
        publishedAt: new Date(),
      },
    });
    eventId = event.id;
    const ticketType = await prisma.ticketType.create({
      data: {
        eventId,
        name: 'Gate GA',
        priceMinor: 110000,
        maxPerOrder: 2,
      },
    });
    ticketTypeId = ticketType.id;
    await prisma.ticketInventory.create({
      data: { ticketTypeId, totalQuantity: 30 },
    });

    const otherOwner = await prisma.user.findUniqueOrThrow({
      where: { email: 'admin@booking.local' },
    });
    const otherOrganizer = await prisma.organizer.create({
      data: {
        ownerUserId: otherOwner.id,
        name: 'Phase6 Other Org',
        slug: `phase6-other-org-${Date.now()}`,
        status: 'ACTIVE',
      },
    });
    otherOrganizerId = otherOrganizer.id;
    const otherEvent = await prisma.event.create({
      data: {
        organizerId: otherOrganizer.id,
        venueId: venue.id,
        categoryId: category.id,
        title: 'Phase6 Other Event',
        slug: `phase6-other-${Date.now()}`,
        status: 'PUBLISHED',
        startsAt: new Date('2027-10-02T13:30:00.000Z'),
        endsAt: new Date('2027-10-02T16:30:00.000Z'),
        salesStartAt: new Date('2026-12-01T00:00:00.000Z'),
        salesEndAt: new Date('2027-10-02T12:00:00.000Z'),
        publishedAt: new Date(),
      },
    });
    otherEventId = otherEvent.id;
  });

  afterAll(async () => {
    const eventIds = [eventId, otherEventId].filter(Boolean);
    if (eventIds.length > 0) {
      const bookingIds = (
        await prisma.booking.findMany({
          where: { eventId: { in: eventIds } },
          select: { id: true },
        })
      ).map((row) => row.id);
      await prisma.checkIn.deleteMany({
        where: { eventId: { in: eventIds } },
      });
      await prisma.ticket.deleteMany({
        where: { eventId: { in: eventIds } },
      });
      if (bookingIds.length > 0) {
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
        where: { ticketType: { eventId: { in: eventIds } } },
      });
      await prisma.ticketType.deleteMany({
        where: { eventId: { in: eventIds } },
      });
      await prisma.event.deleteMany({ where: { id: { in: eventIds } } });
    }
    if (otherOrganizerId) {
      await prisma.organizer.deleteMany({ where: { id: otherOrganizerId } });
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

  async function paidTicket() {
    const booking = await request(app.getHttpServer())
      .post('/api/v1/bookings')
      .set('Authorization', `Bearer ${customerToken}`)
      .set('Idempotency-Key', `phase6-${Date.now()}-${Math.random()}`)
      .send({
        eventId,
        items: [{ ticketTypeId, quantity: 1 }],
      })
      .expect(201);

    const order = await request(app.getHttpServer())
      .post(`/api/v1/bookings/${booking.body.data.id}/payments`)
      .set('Authorization', `Bearer ${customerToken}`)
      .expect(201);
    const paymentId = `pay_ok_${order.body.data.providerOrderId}`;
    await request(app.getHttpServer())
      .post('/api/v1/payments/verify')
      .set('Authorization', `Bearer ${customerToken}`)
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

    const listed = await request(app.getHttpServer())
      .get('/api/v1/tickets')
      .set('Authorization', `Bearer ${customerToken}`)
      .expect(200);
    const ticket = listed.body.data.items.find(
      (row: { bookingId: string }) => row.bookingId === booking.body.data.id,
    );
    const detail = await request(app.getHttpServer())
      .get(`/api/v1/tickets/${ticket.id}`)
      .set('Authorization', `Bearer ${customerToken}`)
      .expect(200);
    return {
      bookingId: booking.body.data.id as string,
      ticketId: ticket.id as string,
      token: detail.body.data.qrPayload as string,
    };
  }

  it('issues QR tickets after payment and lets the owner download them', async () => {
    const issued = await paidTicket();
    expect(issued.token.length).toBeGreaterThan(16);
    expect(issued.token).not.toMatch(/@/);

    const download = await request(app.getHttpServer())
      .get(`/api/v1/tickets/${issued.ticketId}/download`)
      .set('Authorization', `Bearer ${customerToken}`)
      .expect(200);
    expect(download.body.data.qrPngDataUrl).toMatch(/^data:image\/png;base64,/);

    const stored = await prisma.ticket.findUniqueOrThrow({
      where: { id: issued.ticketId },
    });
    expect(stored.tokenHash).not.toBe(issued.token);
    expect(stored.tokenCiphertext).toBeTruthy();
  });

  it('accepts a valid ticket once and rejects duplicates, invalid, and refunded scans', async () => {
    const issued = await paidTicket();

    const verified = await request(app.getHttpServer())
      .post('/api/v1/tickets/verify')
      .set('Authorization', `Bearer ${gateToken}`)
      .send({ token: issued.token, eventId })
      .expect(200);
    expect(verified.body.data.valid).toBe(true);

    const first = await request(app.getHttpServer())
      .post('/api/v1/check-in/scan')
      .set('Authorization', `Bearer ${gateToken}`)
      .send({ token: issued.token, eventId })
      .expect(200);
    expect(first.body.data.result).toBe('SUCCESS');

    const duplicate = await request(app.getHttpServer())
      .post('/api/v1/check-in/scan')
      .set('Authorization', `Bearer ${gateToken}`)
      .send({ token: issued.token, eventId })
      .expect(200);
    expect(duplicate.body.data.result).toBe('DUPLICATE');

    const invalid = await request(app.getHttpServer())
      .post('/api/v1/check-in/scan')
      .set('Authorization', `Bearer ${gateToken}`)
      .send({ token: 'not-a-real-ticket-token-value', eventId })
      .expect(200);
    expect(invalid.body.data.result).toBe('INVALID');

    const refundable = await paidTicket();
    const soldBefore = await prisma.ticketInventory.findUniqueOrThrow({
      where: { ticketTypeId },
    });
    await request(app.getHttpServer())
      .post(`/api/v1/bookings/${refundable.bookingId}/refunds`)
      .set('Authorization', `Bearer ${organizerToken}`)
      .send({ reason: 'phase6 refund' })
      .expect(201);
    const soldAfter = await prisma.ticketInventory.findUniqueOrThrow({
      where: { ticketTypeId },
    });
    expect(soldAfter.soldQuantity).toBe(soldBefore.soldQuantity - 1);
    const refunded = await request(app.getHttpServer())
      .post('/api/v1/check-in/scan')
      .set('Authorization', `Bearer ${gateToken}`)
      .send({ token: refundable.token, eventId })
      .expect(200);
    expect(refunded.body.data.result).toBe('INVALID');

    const history = await request(app.getHttpServer())
      .get(`/api/v1/events/${eventId}/check-ins`)
      .set('Authorization', `Bearer ${gateToken}`)
      .expect(200);
    expect(history.body.data.items.length).toBeGreaterThan(0);
    expect(
      history.body.data.items.some(
        (row: { ticketId: string; result: string }) =>
          row.ticketId === issued.ticketId && row.result === 'SUCCESS',
      ),
    ).toBe(true);
  });

  it('rejects gate staff scanning another organizer event and concurrent double scans', async () => {
    const issued = await paidTicket();

    await request(app.getHttpServer())
      .post('/api/v1/check-in/scan')
      .set('Authorization', `Bearer ${customerToken}`)
      .send({ token: issued.token, eventId })
      .expect(403);

    await request(app.getHttpServer())
      .post('/api/v1/check-in/scan')
      .set('Authorization', `Bearer ${gateToken}`)
      .send({ token: issued.token, eventId: otherEventId })
      .expect(403);

    const concurrentTicket = await paidTicket();
    const scans = await Promise.all(
      Array.from({ length: 8 }, () =>
        request(app.getHttpServer())
          .post('/api/v1/check-in/scan')
          .set('Authorization', `Bearer ${gateToken}`)
          .send({ token: concurrentTicket.token, eventId }),
      ),
    );
    const successes = scans.filter(
      (response) => response.body.data?.result === 'SUCCESS',
    );
    expect(successes).toHaveLength(1);

    const successRows = await prisma.checkIn.count({
      where: { ticketId: concurrentTicket.ticketId, result: 'SUCCESS' },
    });
    expect(successRows).toBe(1);
  });
});
