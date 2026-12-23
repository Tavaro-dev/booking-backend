import type { INestApplication } from '@nestjs/common';
import { WsAdapter } from '@nestjs/platform-ws';
import { Test, type TestingModule } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { AppModule } from '../src/app.module.js';
import { configureApp } from '../src/app.setup.js';
import { PrismaService } from '../src/prisma/prisma.service.js';

describe('Auth rate limits (e2e)', () => {
  let app: INestApplication<App>;
  const previousLimit = process.env.AUTH_THROTTLE_LIMIT;

  beforeAll(async () => {
    process.env.AUTH_THROTTLE_LIMIT = '3';

    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication({ rawBody: true });
    configureApp(app);
    app.useWebSocketAdapter(new WsAdapter(app));
    await app.init();
  });

  afterAll(async () => {
    if (previousLimit === undefined) {
      delete process.env.AUTH_THROTTLE_LIMIT;
    } else {
      process.env.AUTH_THROTTLE_LIMIT = previousLimit;
    }
    await app.get(PrismaService).user.deleteMany({
      where: { email: { startsWith: 'phase2-limit-' } },
    });
    await app.close();
  });

  it('rate-limits login, registration, and password reset', async () => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await request(app.getHttpServer())
        .post('/api/v1/auth/login')
        .send({ email: 'nobody@example.com', password: 'WrongPassword1' })
        .expect(401);
    }
    await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .send({ email: 'nobody@example.com', password: 'WrongPassword1' })
      .expect(429);

    for (let attempt = 0; attempt < 3; attempt += 1) {
      await request(app.getHttpServer())
        .post('/api/v1/auth/register')
        .send({
          email: `phase2-limit-${attempt}-${Date.now()}@example.com`,
          password: 'DevPassword123!',
          firstName: 'Limit',
          lastName: 'Test',
        })
        .expect(201);
    }
    await request(app.getHttpServer())
      .post('/api/v1/auth/register')
      .send({
        email: `phase2-limit-blocked-${Date.now()}@example.com`,
        password: 'DevPassword123!',
        firstName: 'Limit',
        lastName: 'Test',
      })
      .expect(429);

    for (let attempt = 0; attempt < 3; attempt += 1) {
      await request(app.getHttpServer())
        .post('/api/v1/auth/forgot-password')
        .send({ email: 'nobody@example.com' })
        .expect(200);
    }
    await request(app.getHttpServer())
      .post('/api/v1/auth/forgot-password')
      .send({ email: 'nobody@example.com' })
      .expect(429);

    for (let attempt = 0; attempt < 3; attempt += 1) {
      await request(app.getHttpServer())
        .post('/api/v1/auth/reset-password')
        .send({
          token: 'a'.repeat(24),
          password: 'DevPassword123!',
        })
        .expect(400);
    }
    await request(app.getHttpServer())
      .post('/api/v1/auth/reset-password')
      .send({
        token: 'a'.repeat(24),
        password: 'DevPassword123!',
      })
      .expect(429);
  });
});
