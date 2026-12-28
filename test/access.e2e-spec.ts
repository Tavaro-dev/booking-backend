import type { INestApplication } from '@nestjs/common';
import { WsAdapter } from '@nestjs/platform-ws';
import { Test, type TestingModule } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { AppModule } from '../src/app.module.js';
import { configureApp } from '../src/app.setup.js';
import { PrismaService } from '../src/prisma/prisma.service.js';

const PASSWORD = process.env.SEED_USER_PASSWORD ?? 'DevPassword123!';

const accounts = {
  CUSTOMER: 'customer@booking.local',
  ORGANIZER: 'organizer@booking.local',
  ORGANIZER_STAFF: 'staff@booking.local',
  GATE_STAFF: 'gate@booking.local',
  ADMIN: 'admin@booking.local',
  SUPER_ADMIN: 'superadmin@booking.local',
} as const;

const probes: Record<keyof typeof accounts, string> = {
  CUSTOMER: '/api/v1/access/customer',
  ORGANIZER: '/api/v1/access/organizer',
  ORGANIZER_STAFF: '/api/v1/access/organizer-staff',
  GATE_STAFF: '/api/v1/access/gate',
  ADMIN: '/api/v1/access/admin',
  SUPER_ADMIN: '/api/v1/access/super-admin',
};

describe('Role-based access (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  const tokens = new Map<string, string>();
  let ownOrganizerId: string;
  let otherOrganizerId: string;
  let otherOrganizerUserId: string | undefined;

  it.each(['CUSTOMER', 'GATE_STAFF', 'ORGANIZER_STAFF', 'ORGANIZER'] as const)('does not let %s make an organizer, which would give them its rights', async (role) => {
    const [name, token] = ['Authorization', `Bearer ${tokens.get(accounts[role])}`];
    const before = await prisma.organizer.count();
    await request(app.getHttpServer()).post('/api/v1/organizers').set(name, token).send({ name: 'My own' }).expect(403);
    expect(await prisma.organizer.count()).toBe(before);
    if (role === 'GATE_STAFF') await request(app.getHttpServer()).get('/api/v1/store/manage/events').set(name, token).expect(403);
  });

  it('lets an admin make an organizer', async () => {
    const made = await request(app.getHttpServer()).post('/api/v1/organizers').set('Authorization', `Bearer ${tokens.get(accounts.SUPER_ADMIN)}`).send({ name: `By admin ${Date.now()}` }).expect(201);
    const { ownerUserId } = await prisma.organizer.delete({ where: { id: made.body.data.id as string } });
    await prisma.userRole.deleteMany({ where: { userId: ownerUserId, role: { name: 'ORGANIZER' } } });
  });

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication({ rawBody: true });
    configureApp(app);
    app.useWebSocketAdapter(new WsAdapter(app));
    await app.init();
    prisma = app.get(PrismaService);

    for (const email of Object.values(accounts)) {
      const login = await request(app.getHttpServer())
        .post('/api/v1/auth/login')
        .send({ email, password: PASSWORD })
        .expect(200);
      tokens.set(email, login.body.data.accessToken as string);
    }

    const organizer = await prisma.organizer.findUniqueOrThrow({
      where: { slug: 'navedhana-live' },
    });
    ownOrganizerId = organizer.id;

    const otherUser = await prisma.user.create({
      data: {
        email: `phase2-other-org-${Date.now()}@example.com`,
        passwordHash: 'unused',
        firstName: 'Other',
        lastName: 'Organizer',
        status: 'ACTIVE',
        emailVerifiedAt: new Date(),
      },
    });
    otherOrganizerUserId = otherUser.id;
    const other = await prisma.organizer.create({
      data: {
        ownerUserId: otherUser.id,
        name: 'Other Org',
        slug: `other-org-${Date.now()}`,
        status: 'ACTIVE',
      },
    });
    otherOrganizerId = other.id;
  });

  afterAll(async () => {
    if (otherOrganizerId) {
      await prisma.organizer.deleteMany({ where: { id: otherOrganizerId } });
    }
    if (otherOrganizerUserId) {
      await prisma.user.deleteMany({ where: { id: otherOrganizerUserId } });
    }
    await app.close();
  });

  it.each(Object.entries(accounts))(
    '%s can call its own role probe and is denied the others',
    async (role, email) => {
      const token = tokens.get(email);
      await request(app.getHttpServer())
        .get('/api/v1/access/me')
        .set('Authorization', `Bearer ${token}`)
        .expect(200);

      for (const [probeRole, path] of Object.entries(probes)) {
        const allowed =
          probeRole === role ||
          (probeRole === 'ADMIN' && role === 'SUPER_ADMIN');
        await request(app.getHttpServer())
          .get(path)
          .set('Authorization', `Bearer ${token}`)
          .expect(allowed ? 200 : 403);
      }
    },
  );

  it('lets an organizer read only their own organizer resource', async () => {
    const organizerToken = tokens.get(accounts.ORGANIZER);
    const staffToken = tokens.get(accounts.ORGANIZER_STAFF);
    const customerToken = tokens.get(accounts.CUSTOMER);
    const adminToken = tokens.get(accounts.ADMIN);

    await request(app.getHttpServer())
      .get(`/api/v1/access/organizers/${ownOrganizerId}`)
      .set('Authorization', `Bearer ${organizerToken}`)
      .expect(200);

    await request(app.getHttpServer())
      .get(`/api/v1/access/organizers/${ownOrganizerId}`)
      .set('Authorization', `Bearer ${staffToken}`)
      .expect(200);

    await request(app.getHttpServer())
      .get(`/api/v1/access/organizers/${otherOrganizerId}`)
      .set('Authorization', `Bearer ${organizerToken}`)
      .expect(403);

    await request(app.getHttpServer())
      .get(`/api/v1/access/organizers/${ownOrganizerId}`)
      .set('Authorization', `Bearer ${customerToken}`)
      .expect(403);

    await request(app.getHttpServer())
      .get(`/api/v1/access/organizers/${otherOrganizerId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
  });
});
