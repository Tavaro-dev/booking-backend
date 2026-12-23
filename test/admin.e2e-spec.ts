import type { INestApplication } from '@nestjs/common';
import { WsAdapter } from '@nestjs/platform-ws';
import { Test, type TestingModule } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { AppModule } from '../src/app.module.js';
import { configureApp } from '../src/app.setup.js';
import { MailOutboxService } from '../src/auth/mail-outbox.service.js';
import { checkoutSignature } from '../src/payments/razorpay.signatures.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { ensureOrganizerCatalog } from './e2e-catalog.js';

const PASSWORD = process.env.SEED_USER_PASSWORD ?? 'DevPassword123!';
const KEY_SECRET =
  process.env.RAZORPAY_KEY_SECRET ?? 'mock-razorpay-key-secret-32chars!!';

describe('Admin, analytics, and reporting (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let mail: MailOutboxService;
  let adminToken: string;
  let organizerToken: string;
  let staffToken: string;
  let customerToken: string;
  let organizerId: string;
  let otherOrganizerId: string;
  let eventId: string;
  let ticketTypeId: string;
  let bookingId: string;
  let managedUserEmail: string;
  let managedUserId: string;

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

    adminToken = await login('admin@booking.local');
    organizerToken = await login('organizer@booking.local');
    staffToken = await login('staff@booking.local');
    customerToken = await login('customer@booking.local');

    const organizer = await prisma.organizer.findUniqueOrThrow({
      where: { slug: 'navedhana-live' },
    });
    organizerId = organizer.id;
    const { venue, category } = await ensureOrganizerCatalog(
      prisma,
      organizerId,
    );

    const otherOwner = await prisma.user.findUniqueOrThrow({
      where: { email: 'admin@booking.local' },
    });
    const otherOrganizer = await prisma.organizer.create({
      data: {
        ownerUserId: otherOwner.id,
        name: 'Phase8 Other Org',
        slug: `phase8-other-${Date.now()}`,
        status: 'ACTIVE',
      },
    });
    otherOrganizerId = otherOrganizer.id;

    const event = await prisma.event.create({
      data: {
        organizerId,
        venueId: venue.id,
        categoryId: category.id,
        title: 'Phase8 Admin Night',
        slug: `phase8-admin-${Date.now()}`,
        status: 'PUBLISHED',
        startsAt: new Date('2027-12-01T13:30:00.000Z'),
        endsAt: new Date('2027-12-01T16:30:00.000Z'),
        salesStartAt: new Date('2026-12-01T00:00:00.000Z'),
        salesEndAt: new Date('2027-12-01T12:00:00.000Z'),
        publishedAt: new Date(),
      },
    });
    eventId = event.id;
    const ticketType = await prisma.ticketType.create({
      data: {
        eventId,
        name: 'Admin GA',
        priceMinor: 160000,
        maxPerOrder: 2,
      },
    });
    ticketTypeId = ticketType.id;
    await prisma.ticketInventory.create({
      data: { ticketTypeId, totalQuantity: 20 },
    });

    const booking = await request(app.getHttpServer())
      .post('/api/v1/bookings')
      .set('Authorization', `Bearer ${customerToken}`)
      .set('Idempotency-Key', `phase8-${Date.now()}`)
      .send({ eventId, items: [{ ticketTypeId, quantity: 1 }] })
      .expect(201);
    bookingId = booking.body.data.id as string;
    const order = await request(app.getHttpServer())
      .post(`/api/v1/bookings/${bookingId}/payments`)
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

    managedUserEmail = `phase8-user-${Date.now()}@example.com`;
    await request(app.getHttpServer())
      .post('/api/v1/auth/register')
      .send({
        email: managedUserEmail,
        password: PASSWORD,
        firstName: 'Managed',
        lastName: 'User',
      })
      .expect(201);
    const verification = mail.latestFor(managedUserEmail, 'EMAIL_VERIFICATION');
    await request(app.getHttpServer())
      .post('/api/v1/auth/verify-email')
      .send({ token: verification?.token })
      .expect(200);
    managedUserId = (
      await prisma.user.findUniqueOrThrow({
        where: { email: managedUserEmail },
      })
    ).id;
  });

  afterAll(async () => {
    if (bookingId) {
      await prisma.checkIn.deleteMany({
        where: { ticket: { bookingId } },
      });
      await prisma.ticket.deleteMany({ where: { bookingId } });
      const refunds = await prisma.refund.findMany({
        where: { bookingId },
        select: { id: true },
      });
      if (refunds.length > 0) {
        await prisma.reconciliationRecord.deleteMany({
          where: { refundId: { in: refunds.map((row) => row.id) } },
        });
      }
      await prisma.refund.deleteMany({ where: { bookingId } });
      await prisma.payment.deleteMany({ where: { bookingId } });
      await prisma.inventoryReservation.deleteMany({ where: { bookingId } });
      await prisma.booking.deleteMany({ where: { id: bookingId } });
    }
    if (eventId) {
      await prisma.ticketInventory.deleteMany({
        where: { ticketType: { eventId } },
      });
      await prisma.ticketType.deleteMany({ where: { eventId } });
      await prisma.event.deleteMany({ where: { id: eventId } });
    }
    if (otherOrganizerId) {
      await prisma.organizer.deleteMany({ where: { id: otherOrganizerId } });
    }
    if (managedUserId) {
      await prisma.notification.deleteMany({ where: { userId: managedUserId } });
      await prisma.user.deleteMany({ where: { id: managedUserId } });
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

  it('isolates admin APIs and paginates user lists', async () => {
    await request(app.getHttpServer())
      .get('/api/v1/admin/dashboard')
      .set('Authorization', `Bearer ${customerToken}`)
      .expect(403);
    await request(app.getHttpServer())
      .get('/api/v1/admin/users')
      .set('Authorization', `Bearer ${organizerToken}`)
      .expect(403);

    const page = await request(app.getHttpServer())
      .get('/api/v1/admin/users')
      .query({ page: 1, limit: 1 })
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(page.body.data.items).toHaveLength(1);
    expect(page.body.data.limit).toBe(1);
    expect(page.body.data.total).toBeGreaterThan(1);
    expect(page.body.data.items[0].passwordHash).toBeUndefined();
  });

  it('isolates organizer reports and hides sales from staff', async () => {
    await request(app.getHttpServer())
      .get(`/api/v1/organizers/${otherOrganizerId}/reports/sales`)
      .set('Authorization', `Bearer ${organizerToken}`)
      .expect(403);
    await request(app.getHttpServer())
      .get(`/api/v1/organizers/${organizerId}/reports/sales`)
      .set('Authorization', `Bearer ${staffToken}`)
      .expect(403);

    const sales = await request(app.getHttpServer())
      .get(`/api/v1/organizers/${organizerId}/reports/sales`)
      .set('Authorization', `Bearer ${organizerToken}`)
      .expect(200);
    const bookingCount = await prisma.booking.count({
      where: {
        event: { organizerId },
        status: { in: ['CONFIRMED', 'REFUNDED'] },
      },
    });
    expect(sales.body.data.bookingCount).toBe(bookingCount);

    const attendance = await request(app.getHttpServer())
      .get(`/api/v1/organizers/${organizerId}/reports/attendance`)
      .query({ eventId })
      .set('Authorization', `Bearer ${staffToken}`)
      .expect(200);
    const issued = await prisma.ticket.count({ where: { eventId } });
    expect(attendance.body.data.issued).toBe(issued);
  });

  it('matches revenue analytics to captured payments and refunds', async () => {
    const analytics = await request(app.getHttpServer())
      .get('/api/v1/admin/analytics/revenue')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    const captured = await prisma.payment.aggregate({
      where: { status: { in: ['CAPTURED', 'PARTIALLY_REFUNDED', 'REFUNDED'] } },
      _sum: { amountMinor: true },
    });
    const refunded = await prisma.refund.aggregate({
      where: { status: 'PROCESSED' },
      _sum: { amountMinor: true },
    });
    expect(analytics.body.data.grossMinor).toBe(captured._sum.amountMinor ?? 0);
    expect(analytics.body.data.refundMinor).toBe(refunded._sum.amountMinor ?? 0);

    const bookings = await request(app.getHttpServer())
      .get('/api/v1/admin/analytics/bookings')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    const total = await prisma.booking.count();
    expect(bookings.body.data.total).toBe(total);

    const adminBooking = await request(app.getHttpServer())
      .get(`/api/v1/admin/bookings/${bookingId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(adminBooking.body.data.userId).toBeDefined();
    expect(adminBooking.body.data.email).toBeUndefined();
  });

  it('audits user deactivation and event moderation', async () => {
    await request(app.getHttpServer())
      .patch(`/api/v1/admin/users/${managedUserId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ status: 'DEACTIVATED' })
      .expect(200);

    await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .send({ email: managedUserEmail, password: PASSWORD })
      .expect(401);

    const userAudit = await prisma.auditLog.findFirst({
      where: {
        action: 'admin.user.status',
        resourceId: managedUserId,
      },
    });
    expect(userAudit).toBeTruthy();

    await request(app.getHttpServer())
      .post(`/api/v1/admin/events/${eventId}/unpublish`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    await request(app.getHttpServer())
      .get(`/api/v1/events/${eventId}`)
      .expect(404);
    const eventAudit = await prisma.auditLog.findFirst({
      where: { action: 'admin.event.unpublish', resourceId: eventId },
    });
    expect(eventAudit).toBeTruthy();

    const dashboard = await request(app.getHttpServer())
      .get('/api/v1/admin/dashboard')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(dashboard.body.data.revenue.grossMinor).toBeGreaterThanOrEqual(160000);
  });
});
