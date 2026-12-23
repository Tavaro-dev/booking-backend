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
  createPublishedFixtureEvent,
  ensureOrganizerCatalog,
} from './e2e-catalog.js';

const PASSWORD = process.env.SEED_USER_PASSWORD ?? 'DevPassword123!';

describe('Inventory and bookings (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let bookings: BookingsService;
  let customerToken: string;
  let otherToken: string;
  let eventId: string;
  let gaTicketId: string;
  let gaPrice: number;
  const createdBookingIds: string[] = [];
  let concurrencyEventId: string | undefined;
  let draftEventId: string | undefined;
  let organizerId: string;
  let venueId: string;
  let categoryId: string;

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

    customerToken = await login('customer@booking.local');
    otherToken = await login('organizer@booking.local');

    const organizer = await prisma.organizer.findUniqueOrThrow({
      where: { slug: 'navedhana-live' },
    });
    organizerId = organizer.id;
    const catalog = await ensureOrganizerCatalog(prisma, organizerId);
    venueId = catalog.venue.id;
    categoryId = catalog.category.id;
    const published = await createPublishedFixtureEvent(prisma, {
      organizerId,
      venueId,
      categoryId,
      title: 'E2E Booking Night',
      slug: `e2e-booking-${Date.now()}`,
      totalQuantity: 500,
    });
    eventId = published.event.id;
    gaTicketId = published.ticketType.id;
    gaPrice = published.ticketType.priceMinor;
    const draft = await createPublishedFixtureEvent(prisma, {
      organizerId,
      venueId,
      categoryId,
      title: 'E2E Booking Draft',
      slug: `e2e-booking-draft-${Date.now()}`,
      status: 'DRAFT',
    });
    draftEventId = draft.event.id;
  });

  afterAll(async () => {
    if (createdBookingIds.length > 0) {
      await prisma.inventoryReservation.deleteMany({
        where: { bookingId: { in: createdBookingIds } },
      });
      await prisma.bookingItem.deleteMany({
        where: { bookingId: { in: createdBookingIds } },
      });
      await prisma.booking.deleteMany({
        where: { id: { in: createdBookingIds } },
      });
    }
    const extraEventIds = [eventId, concurrencyEventId, draftEventId].filter(
      (id): id is string => Boolean(id),
    );
    if (extraEventIds.length > 0) {
      await prisma.inventoryReservation.deleteMany({
        where: { ticketType: { eventId: { in: extraEventIds } } },
      });
      await prisma.booking.deleteMany({
        where: { eventId: { in: extraEventIds } },
      });
      await prisma.ticketInventory.deleteMany({
        where: { ticketType: { eventId: { in: extraEventIds } } },
      });
      await prisma.ticketType.deleteMany({
        where: { eventId: { in: extraEventIds } },
      });
      await prisma.event.deleteMany({ where: { id: { in: extraEventIds } } });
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

  it('returns server-side availability and prices', async () => {
    const availability = await request(app.getHttpServer())
      .get(`/api/v1/events/${eventId}/availability`)
      .expect(200);

    const ga = availability.body.data.ticketTypes.find(
      (row: { ticketTypeId: string }) => row.ticketTypeId === gaTicketId,
    );
    expect(ga.priceMinor).toBe(gaPrice);
    expect(ga.availableQuantity).toBeGreaterThan(0);

    await request(app.getHttpServer())
      .post('/api/v1/bookings')
      .set('Authorization', `Bearer ${customerToken}`)
      .send({
        eventId,
        items: [{ ticketTypeId: gaTicketId, quantity: 1 }],
      })
      .expect(400);

    await request(app.getHttpServer())
      .post('/api/v1/bookings')
      .send({
        eventId,
        items: [{ ticketTypeId: gaTicketId, quantity: 1 }],
      })
      .expect(401);
  });

  it('creates a reserved booking with server-calculated totals and idempotent retries', async () => {
    const key = `phase4-idem-${Date.now()}`;
    await request(app.getHttpServer())
      .post('/api/v1/bookings')
      .set('Authorization', `Bearer ${customerToken}`)
      .set('Idempotency-Key', key)
      .send({
        eventId,
        items: [{ ticketTypeId: gaTicketId, quantity: 2 }],
        totalMinor: 1,
      })
      .expect(400);

    const created = await request(app.getHttpServer())
      .post('/api/v1/bookings')
      .set('Authorization', `Bearer ${customerToken}`)
      .set('Idempotency-Key', key)
      .send({
        eventId,
        items: [{ ticketTypeId: gaTicketId, quantity: 2 }],
      })
      .expect(201);

    createdBookingIds.push(created.body.data.id);
    expect(created.body.data.status).toBe('RESERVED');
    expect(created.body.data.items[0].unitPriceMinor).toBe(gaPrice);
    expect(created.body.data.totalMinor).toBe(gaPrice * 2);

    const replay = await request(app.getHttpServer())
      .post('/api/v1/bookings')
      .set('Authorization', `Bearer ${customerToken}`)
      .set('Idempotency-Key', key)
      .send({
        eventId,
        items: [{ ticketTypeId: gaTicketId, quantity: 2 }],
      })
      .expect(201);
    expect(replay.body.data.id).toBe(created.body.data.id);

    await request(app.getHttpServer())
      .post('/api/v1/bookings')
      .set('Authorization', `Bearer ${customerToken}`)
      .set('Idempotency-Key', key)
      .send({
        eventId,
        items: [{ ticketTypeId: gaTicketId, quantity: 1 }],
      })
      .expect(409);

    await request(app.getHttpServer())
      .get(`/api/v1/bookings/${created.body.data.id}`)
      .set('Authorization', `Bearer ${otherToken}`)
      .expect(404);

    const listed = await request(app.getHttpServer())
      .get('/api/v1/bookings')
      .set('Authorization', `Bearer ${customerToken}`)
      .expect(200);
    expect(
      listed.body.data.items.some(
        (row: { id: string }) => row.id === created.body.data.id,
      ),
    ).toBe(true);
  });

  it('rejects quantities above the ticket type limit and unpublished events', async () => {
    await request(app.getHttpServer())
      .post('/api/v1/bookings')
      .set('Authorization', `Bearer ${customerToken}`)
      .set('Idempotency-Key', `phase4-limit-${Date.now()}`)
      .send({
        eventId,
        items: [{ ticketTypeId: gaTicketId, quantity: 50 }],
      })
      .expect(400);

    const draftTicket = await prisma.ticketType.findFirstOrThrow({
      where: { eventId: draftEventId },
    });
    await request(app.getHttpServer())
      .post('/api/v1/bookings')
      .set('Authorization', `Bearer ${customerToken}`)
      .set('Idempotency-Key', `phase4-draft-${Date.now()}`)
      .send({
        eventId: draftEventId,
        items: [{ ticketTypeId: draftTicket.id, quantity: 1 }],
      })
      .expect(404);
  });

  it('releases inventory when a booking is cancelled or expires', async () => {
    const before = await prisma.ticketInventory.findUniqueOrThrow({
      where: { ticketTypeId: gaTicketId },
    });

    const cancelled = await request(app.getHttpServer())
      .post('/api/v1/bookings')
      .set('Authorization', `Bearer ${customerToken}`)
      .set('Idempotency-Key', `phase4-cancel-${Date.now()}`)
      .send({
        eventId,
        items: [{ ticketTypeId: gaTicketId, quantity: 1 }],
      })
      .expect(201);
    createdBookingIds.push(cancelled.body.data.id);

    await request(app.getHttpServer())
      .post(`/api/v1/bookings/${cancelled.body.data.id}/cancel`)
      .set('Authorization', `Bearer ${customerToken}`)
      .expect(200);

    const afterCancel = await prisma.ticketInventory.findUniqueOrThrow({
      where: { ticketTypeId: gaTicketId },
    });
    expect(afterCancel.reservedQuantity).toBe(before.reservedQuantity);

    const expiring = await request(app.getHttpServer())
      .post('/api/v1/bookings')
      .set('Authorization', `Bearer ${customerToken}`)
      .set('Idempotency-Key', `phase4-expire-${Date.now()}`)
      .send({
        eventId,
        items: [{ ticketTypeId: gaTicketId, quantity: 1 }],
      })
      .expect(201);
    createdBookingIds.push(expiring.body.data.id);

    await prisma.booking.update({
      where: { id: expiring.body.data.id },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    await prisma.inventoryReservation.updateMany({
      where: { bookingId: expiring.body.data.id },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });

    expect(await bookings.expireDue()).toBeGreaterThan(0);

    const expired = await prisma.booking.findUniqueOrThrow({
      where: { id: expiring.body.data.id },
    });
    expect(expired.status).toBe('EXPIRED');

    const afterExpire = await prisma.ticketInventory.findUniqueOrThrow({
      where: { ticketTypeId: gaTicketId },
    });
    expect(afterExpire.reservedQuantity).toBe(before.reservedQuantity);
  });

  it('does not oversell inventory under concurrent booking attempts', async () => {
    const event = await prisma.event.create({
      data: {
        organizerId,
        venueId,
        categoryId,
        title: 'Phase4 Concurrent Drop',
        slug: `phase4-concurrent-${Date.now()}`,
        status: 'PUBLISHED',
        startsAt: new Date('2027-08-01T13:30:00.000Z'),
        endsAt: new Date('2027-08-01T16:30:00.000Z'),
        salesStartAt: new Date('2026-12-01T00:00:00.000Z'),
        salesEndAt: new Date('2027-08-01T12:00:00.000Z'),
        publishedAt: new Date(),
      },
    });
    concurrencyEventId = event.id;

    const ticketType = await prisma.ticketType.create({
      data: {
        eventId: event.id,
        name: 'Drop',
        priceMinor: 10000,
        maxPerOrder: 1,
      },
    });
    await prisma.ticketInventory.create({
      data: { ticketTypeId: ticketType.id, totalQuantity: 3 },
    });

    const attempts = await Promise.all(
      Array.from({ length: 12 }, (_, index) =>
        request(app.getHttpServer())
          .post('/api/v1/bookings')
          .set('Authorization', `Bearer ${customerToken}`)
          .set('Idempotency-Key', `phase4-race-${Date.now()}-${index}`)
          .send({
            eventId: event.id,
            items: [{ ticketTypeId: ticketType.id, quantity: 1 }],
          }),
      ),
    );

    const successes = attempts.filter((response) => response.status === 201);
    const conflicts = attempts.filter((response) => response.status === 409);
    expect(successes).toHaveLength(3);
    expect(conflicts.length).toBe(9);

    const inventory = await prisma.ticketInventory.findUniqueOrThrow({
      where: { ticketTypeId: ticketType.id },
    });
    expect(inventory.reservedQuantity + inventory.soldQuantity).toBe(3);
    expect(inventory.reservedQuantity).toBeLessThanOrEqual(
      inventory.totalQuantity,
    );
  });
});
