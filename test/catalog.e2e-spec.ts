import type { INestApplication } from '@nestjs/common';
import { WsAdapter } from '@nestjs/platform-ws';
import { Test, type TestingModule } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { AppModule } from '../src/app.module.js';
import { configureApp } from '../src/app.setup.js';
import { MailOutboxService } from '../src/auth/mail-outbox.service.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import {
  createPublishedFixtureEvent,
  ensureOrganizerCatalog,
} from './e2e-catalog.js';

const PASSWORD = process.env.SEED_USER_PASSWORD ?? 'DevPassword123!';

describe('Organizer and event catalog (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let mail: MailOutboxService;
  let organizerToken: string;
  let staffToken: string;
  let customerToken: string;
  let organizerId: string;
  let venueId: string;
  let categoryId: string;
  let otherOrganizerToken: string;
  let otherOrganizerId: string;
  const createdEmails: string[] = [];
  const createdEventIds: string[] = [];
  const createdOrganizerIds: string[] = [];
  let publishedSlug: string;
  let draftSlug: string;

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

    organizerToken = await login('organizer@booking.local');
    staffToken = await login('staff@booking.local');
    customerToken = await login('customer@booking.local');

    const organizer = await prisma.organizer.findUniqueOrThrow({
      where: { slug: 'navedhana-live' },
    });
    organizerId = organizer.id;
    const catalog = await ensureOrganizerCatalog(prisma, organizerId);
    venueId = catalog.venue.id;
    categoryId = catalog.category.id;

    publishedSlug = `e2e-published-${Date.now()}`;
    draftSlug = `e2e-draft-${Date.now()}`;
    const published = await createPublishedFixtureEvent(prisma, {
      organizerId,
      venueId,
      categoryId,
      title: 'E2E Catalog Night',
      slug: publishedSlug,
    });
    const draft = await createPublishedFixtureEvent(prisma, {
      organizerId,
      venueId,
      categoryId,
      title: 'E2E Catalog Draft',
      slug: draftSlug,
      status: 'DRAFT',
    });
    createdEventIds.push(published.event.id, draft.event.id);

    const other = await registerVerifyLogin('other-org');
    otherOrganizerToken = other.token;
    const { id: ownerUserId } = await prisma.user.findUniqueOrThrow({ where: { email: other.email } });
    const created = await prisma.organizer.create({
      data: {
        ownerUserId,
        name: 'Phase3 Other Org',
        slug: `phase3-other-${Date.now()}`,
        status: 'ACTIVE',
        members: { create: { userId: ownerUserId, role: 'OWNER', status: 'ACTIVE' } },
      },
    });
    otherOrganizerId = created.id;
    createdOrganizerIds.push(otherOrganizerId);
  });

  afterAll(async () => {
    if (createdEventIds.length > 0) {
      await prisma.ticketInventory.deleteMany({
        where: { ticketType: { eventId: { in: createdEventIds } } },
      });
      await prisma.ticketType.deleteMany({
        where: { eventId: { in: createdEventIds } },
      });
      await prisma.event.deleteMany({ where: { id: { in: createdEventIds } } });
    }
    if (createdOrganizerIds.length > 0) {
      await prisma.venue.deleteMany({
        where: { organizerId: { in: createdOrganizerIds } },
      });
      await prisma.organizer.deleteMany({
        where: { id: { in: createdOrganizerIds } },
      });
    }
    if (createdEmails.length > 0) {
      await prisma.user.deleteMany({ where: { email: { in: createdEmails } } });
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

  async function registerVerifyLogin(label: string) {
    const email = `phase3-${label}-${Date.now()}@example.com`;
    createdEmails.push(email);
    await request(app.getHttpServer())
      .post('/api/v1/auth/register')
      .send({
        email,
        password: PASSWORD,
        firstName: 'Phase',
        lastName: 'Three',
      })
      .expect(201);
    const token = mail.latestFor(email, 'EMAIL_VERIFICATION')?.token;
    await request(app.getHttpServer())
      .post('/api/v1/auth/verify-email')
      .send({ token })
      .expect(200);
    return { email, token: await login(email) };
  }

  function draftPayload(title: string) {
    return {
      title,
      summary: 'Phase 3 catalog fixture',
      description: 'Created by catalog e2e tests.',
      coverImageUrl: 'https://cdn.example.invalid/events/phase3.jpg',
      categoryId,
      venueId,
      startsAt: '2027-06-20T13:30:00.000Z',
      endsAt: '2027-06-20T17:30:00.000Z',
      salesStartAt: '2027-01-01T00:00:00.000Z',
      salesEndAt: '2027-06-20T12:00:00.000Z',
      ticketTypes: [
        {
          name: 'General Admission',
          priceMinor: 129900,
          totalQuantity: 40,
        },
      ],
    };
  }

  it('lets customers browse, search, and paginate published events', async () => {
    const list = await request(app.getHttpServer())
      .get('/api/v1/events')
      .query({ q: 'E2E Catalog', city: 'Hyderabad', category: 'e2e-concerts' })
      .expect(200);

    expect(list.body.data.items.length).toBeGreaterThan(0);
    expect(list.body.data.items[0].status).toBe('PUBLISHED');
    expect(list.body.data.items[0].organizer.ownerUserId).toBeUndefined();
    expect(list.body.data.items[0].ticketTypes[0].inventory).toBeUndefined();
    expect(list.body.data.page).toBe(1);

    const page = await request(app.getHttpServer())
      .get('/api/v1/events')
      .query({ limit: 1, page: 1 })
      .expect(200);
    expect(page.body.data.items).toHaveLength(1);
    expect(page.body.data.limit).toBe(1);

    const detail = await request(app.getHttpServer())
      .get(`/api/v1/events/${publishedSlug}`)
      .expect(200);
    expect(detail.body.data.slug).toBe(publishedSlug);

    await request(app.getHttpServer())
      .get(`/api/v1/events/${draftSlug}`)
      .expect(404);
  });

  it('rejects invalid event dates and customer event management', async () => {
    await request(app.getHttpServer())
      .post(`/api/v1/organizers/${organizerId}/events`)
      .set('Authorization', `Bearer ${customerToken}`)
      .send(draftPayload('Phase3 Customer Event'))
      .expect(403);

    await request(app.getHttpServer())
      .post(`/api/v1/organizers/${organizerId}/events`)
      .set('Authorization', `Bearer ${organizerToken}`)
      .send({
        ...draftPayload('Phase3 Bad Dates'),
        salesEndAt: '2027-06-20T14:00:00.000Z',
      })
      .expect(400);
  });

  it('lets an organizer manage only their own events', async () => {
    const created = await request(app.getHttpServer())
      .post(`/api/v1/organizers/${organizerId}/events`)
      .set('Authorization', `Bearer ${organizerToken}`)
      .send(draftPayload(`Phase3 Night ${Date.now()}`))
      .expect(201);
    const eventId = created.body.data.id as string;
    createdEventIds.push(eventId);
    expect(created.body.data.status).toBe('DRAFT');

    await request(app.getHttpServer())
      .get(`/api/v1/events/${eventId}`)
      .expect(404);

    await request(app.getHttpServer())
      .patch(`/api/v1/organizers/${organizerId}/events/${eventId}`)
      .set('Authorization', `Bearer ${otherOrganizerToken}`)
      .send({ summary: 'Hijack' })
      .expect(403);

    await request(app.getHttpServer())
      .patch(`/api/v1/organizers/${otherOrganizerId}/events/${eventId}`)
      .set('Authorization', `Bearer ${otherOrganizerToken}`)
      .send({ summary: 'Hijack' })
      .expect(404);

    await request(app.getHttpServer())
      .patch(`/api/v1/organizers/${organizerId}/events/${eventId}`)
      .set('Authorization', `Bearer ${staffToken}`)
      .send({ summary: 'Updated by staff' })
      .expect(200);

    const published = await request(app.getHttpServer())
      .post(`/api/v1/organizers/${organizerId}/events/${eventId}/publish`)
      .set('Authorization', `Bearer ${organizerToken}`)
      .expect(200);
    expect(published.body.data.status).toBe('PUBLISHED');

    await request(app.getHttpServer())
      .get(`/api/v1/events/${eventId}`)
      .expect(200);

    await request(app.getHttpServer())
      .patch(`/api/v1/organizers/${organizerId}/events/${eventId}`)
      .set('Authorization', `Bearer ${organizerToken}`)
      .send({ venueId })
      .expect(400);

    await request(app.getHttpServer())
      .post(`/api/v1/organizers/${organizerId}/events/${eventId}/unpublish`)
      .set('Authorization', `Bearer ${organizerToken}`)
      .expect(200);

    await request(app.getHttpServer())
      .delete(`/api/v1/organizers/${organizerId}/events/${eventId}`)
      .set('Authorization', `Bearer ${organizerToken}`)
      .expect(200);

    createdEventIds.splice(createdEventIds.indexOf(eventId), 1);
  });

  it('supports organizer dashboard, staff invites, and member permissions', async () => {
    const dashboard = await request(app.getHttpServer())
      .get(`/api/v1/organizers/${organizerId}/dashboard`)
      .set('Authorization', `Bearer ${organizerToken}`)
      .expect(200);
    expect(dashboard.body.data.events.total).toBeGreaterThan(0);

    await request(app.getHttpServer())
      .get(`/api/v1/organizers/${organizerId}/dashboard`)
      .set('Authorization', `Bearer ${otherOrganizerToken}`)
      .expect(403);

    const invitee = await registerVerifyLogin('staff');
    const invited = await request(app.getHttpServer())
      .post(`/api/v1/organizers/${organizerId}/members`)
      .set('Authorization', `Bearer ${organizerToken}`)
      .send({
        email: invitee.email,
        role: 'STAFF',
        permissionCodes: ['events.manage'],
      })
      .expect(201);

    await request(app.getHttpServer())
      .post(`/api/v1/organizers/invites/${invited.body.data.id}/accept`)
      .set('Authorization', `Bearer ${invitee.token}`)
      .expect(200);

    const updated = await request(app.getHttpServer())
      .put(
        `/api/v1/organizers/${organizerId}/members/${invited.body.data.id}/permissions`,
      )
      .set('Authorization', `Bearer ${organizerToken}`)
      .send({ permissionCodes: ['events.manage', 'organizer.manage'] })
      .expect(200);
    expect(updated.body.data.permissionCodes).toEqual(
      expect.arrayContaining(['events.manage', 'organizer.manage']),
    );
  });
});
