import type { INestApplication } from '@nestjs/common';
import { WsAdapter } from '@nestjs/platform-ws';
import { Test, type TestingModule } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import type { Redis } from 'ioredis';
import { AppModule } from '../src/app.module.js';
import { configureApp } from '../src/app.setup.js';
import { MailOutboxService } from '../src/auth/mail-outbox.service.js';
import { REDIS } from '../src/infrastructure/redis/redis.constants.js';
import { PrismaService } from '../src/prisma/prisma.service.js';

const PASSWORD = 'DevPassword123!';

describe('Authentication (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let mail: MailOutboxService;
  const createdEmails: string[] = [];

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
  });

  afterAll(async () => {
    if (createdEmails.length > 0) {
      await prisma.user.deleteMany({
        where: { email: { in: createdEmails } },
      });
    }
    await app.close();
  });

  function uniqueEmail(label: string): string {
    const email = `phase2-${label}-${Date.now()}@example.com`;
    createdEmails.push(email);
    return email;
  }

  async function registerAndVerify(email: string) {
    await request(app.getHttpServer())
      .post('/api/v1/auth/register')
      .send({
        email,
        password: PASSWORD,
        firstName: 'Test',
        lastName: 'User',
      })
      .expect(201);

    const message = mail.latestFor(email, 'EMAIL_VERIFICATION');
    expect(message?.token).toBeDefined();

    await request(app.getHttpServer())
      .post('/api/v1/auth/verify-email')
      .send({ token: message?.token })
      .expect(200);
  }

  it('registers, verifies, logs in, and returns the current user', async () => {
    const email = uniqueEmail('flow');
    await registerAndVerify(email);

    const login = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .send({ email, password: PASSWORD })
      .expect(200);

    expect(login.body.data.accessToken).toBeDefined();
    expect(login.body.data.refreshToken).toBeDefined();
    expect(login.body.data.user.email).toBe(email);
    expect([login.headers['set-cookie']].flat().join(';')).toMatch(/HttpOnly/i);

    const me = await request(app.getHttpServer())
      .get('/api/v1/auth/me')
      .set('Authorization', `Bearer ${login.body.data.accessToken}`)
      .expect(200);

    expect(me.body.data.email).toBe(email);
    expect(me.body.data.roles).toContain('CUSTOMER');
  });

  it('does not reveal whether an email is already registered', async () => {
    const email = uniqueEmail('dup');
    await registerAndVerify(email);

    const duplicate = await request(app.getHttpServer())
      .post('/api/v1/auth/register')
      .send({
        email,
        password: PASSWORD,
        firstName: 'Test',
        lastName: 'User',
      })
      .expect(201);

    expect(duplicate.body.data.message).toMatch(/If this email can be registered/);
    expect(await prisma.user.count({ where: { email } })).toBe(1);
  });

  it('rejects unverified login only after a correct password', async () => {
    const email = uniqueEmail('unverified');
    await request(app.getHttpServer())
      .post('/api/v1/auth/register')
      .send({
        email,
        password: PASSWORD,
        firstName: 'Test',
        lastName: 'User',
      })
      .expect(201);

    const unverified = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .send({ email, password: PASSWORD })
      .expect(403);
    expect(unverified.body.error.message).toBe('Email verification required');

    const unknown = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .send({ email: 'missing@example.com', password: PASSWORD })
      .expect(401);
    const wrong = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .send({ email, password: 'WrongPassword1' })
      .expect(401);

    expect(unknown.body.error.message).toBe(wrong.body.error.message);
  });

  it('rotates refresh tokens and revokes the family on reuse', async () => {
    const email = uniqueEmail('refresh');
    await registerAndVerify(email);

    const login = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .send({ email, password: PASSWORD })
      .expect(200);

    const firstRefresh = login.body.data.refreshToken as string;
    const rotated = await request(app.getHttpServer())
      .post('/api/v1/auth/refresh')
      .send({ refreshToken: firstRefresh })
      .expect(200);

    const secondRefresh = rotated.body.data.refreshToken as string;
    expect(secondRefresh).not.toBe(firstRefresh);

    const raced = await request(app.getHttpServer())
      .post('/api/v1/auth/refresh')
      .send({ refreshToken: firstRefresh })
      .expect(200);
    expect(raced.body.data.refreshToken).toBe(secondRefresh);

    const continued = await request(app.getHttpServer())
      .post('/api/v1/auth/refresh')
      .send({ refreshToken: secondRefresh })
      .expect(200);
    const thirdRefresh = continued.body.data.refreshToken as string;

    const user = await prisma.user.findUniqueOrThrow({ where: { email } });
    await prisma.authSession.updateMany({
      where: { userId: user.id },
      data: { lastUsedAt: new Date(Date.now() - 16_000) },
    });
    const redis = app.get<Redis>(REDIS);
    const graceKeys = await redis.keys('auth:refresh-grace:*');
    if (graceKeys.length > 0) {
      await redis.del(...graceKeys);
    }

    await request(app.getHttpServer())
      .post('/api/v1/auth/refresh')
      .send({ refreshToken: secondRefresh })
      .expect(401);

    await request(app.getHttpServer())
      .post('/api/v1/auth/refresh')
      .send({ refreshToken: thirdRefresh })
      .expect(401);
  });

  it('revokes the session on logout', async () => {
    const email = uniqueEmail('logout');
    await registerAndVerify(email);

    const login = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .send({ email, password: PASSWORD })
      .expect(200);

    await request(app.getHttpServer())
      .post('/api/v1/auth/logout')
      .set('Authorization', `Bearer ${login.body.data.accessToken}`)
      .send({})
      .expect(200);

    await request(app.getHttpServer())
      .get('/api/v1/auth/me')
      .set('Authorization', `Bearer ${login.body.data.accessToken}`)
      .expect(401);

    await request(app.getHttpServer())
      .post('/api/v1/auth/refresh')
      .send({ refreshToken: login.body.data.refreshToken })
      .expect(401);
  });

  it('resets a password, revokes sessions, and hides unknown emails', async () => {
    const email = uniqueEmail('reset');
    await registerAndVerify(email);

    const login = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .send({ email, password: PASSWORD })
      .expect(200);

    const unknown = await request(app.getHttpServer())
      .post('/api/v1/auth/forgot-password')
      .send({ email: 'nobody@example.com' })
      .expect(200);
    const known = await request(app.getHttpServer())
      .post('/api/v1/auth/forgot-password')
      .send({ email })
      .expect(200);
    expect(unknown.body.data.message).toBe(known.body.data.message);

    const reset = mail.latestFor(email, 'PASSWORD_RESET');
    await request(app.getHttpServer())
      .post('/api/v1/auth/reset-password')
      .send({ token: reset?.token, password: 'NewPassword123!' })
      .expect(200);

    await request(app.getHttpServer())
      .post('/api/v1/auth/refresh')
      .send({ refreshToken: login.body.data.refreshToken })
      .expect(401);

    await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .send({ email, password: PASSWORD })
      .expect(401);

    await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .send({ email, password: 'NewPassword123!' })
      .expect(200);
  });

  it('changes password, lists sessions, and deactivates the account', async () => {
    const email = uniqueEmail('account');
    await registerAndVerify(email);

    const login = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .send({ email, password: PASSWORD })
      .expect(200);
    const token = login.body.data.accessToken as string;

    const sessions = await request(app.getHttpServer())
      .get('/api/v1/auth/sessions')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    expect(sessions.body.data).toHaveLength(1);
    expect(sessions.body.data[0].current).toBe(true);
    expect(sessions.body.data[0].refreshTokenHash).toBeUndefined();

    await request(app.getHttpServer())
      .post('/api/v1/auth/change-password')
      .set('Authorization', `Bearer ${token}`)
      .send({ currentPassword: PASSWORD, newPassword: 'ChangedPassword1' })
      .expect(200);

    await request(app.getHttpServer())
      .get('/api/v1/auth/me')
      .set('Authorization', `Bearer ${token}`)
      .expect(401);

    const relogin = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .send({ email, password: 'ChangedPassword1' })
      .expect(200);

    await request(app.getHttpServer())
      .post('/api/v1/auth/deactivate')
      .set('Authorization', `Bearer ${relogin.body.data.accessToken}`)
      .send({ password: 'ChangedPassword1' })
      .expect(200);

    await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .send({ email, password: 'ChangedPassword1' })
      .expect(401);
  });

  it('rejects protected routes without a token', async () => {
    await request(app.getHttpServer()).get('/api/v1/auth/me').expect(401);
  });
});
