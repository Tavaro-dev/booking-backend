import { Test, type TestingModule } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import { WsAdapter } from '@nestjs/platform-ws';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { AppModule } from './../src/app.module.js';
import { configureApp } from './../src/app.setup.js';

describe('Booking backend foundation (e2e)', () => {
  let app: INestApplication<App>;

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication({ rawBody: true });
    configureApp(app);
    app.useWebSocketAdapter(new WsAdapter(app));
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  it('GET /health returns liveness without the API envelope', async () => {
    const response = await request(app.getHttpServer())
      .get('/health')
      .expect(200);

    expect(response.body).toEqual({ status: 'ok' });
    expect(response.headers['x-request-id']).toBeDefined();
  });

  it('GET /ready reports PostgreSQL and Redis', async () => {
    const response = await request(app.getHttpServer())
      .get('/ready')
      .expect(200);

    expect(response.body.status).toBe('ok');
    expect(response.body.info.database.status).toBe('up');
    expect(response.body.info.redis.status).toBe('up');
  });

  it('GET /api/v1/status returns the versioned envelope', async () => {
    const response = await request(app.getHttpServer())
      .get('/api/v1/status')
      .expect(200);

    expect(response.body.success).toBe(true);
    expect(response.body.data).toMatchObject({
      name: 'booking-backend',
      version: 'v1',
      status: 'ok',
    });
    expect(response.body.meta.requestId).toBeDefined();
  });

  it('rejects an invalid status query', async () => {
    const response = await request(app.getHttpServer())
      .get('/api/v1/status')
      .query({ verbose: 'maybe' })
      .expect(400);

    expect(response.body.success).toBe(false);
    expect(response.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('serves Swagger UI and the OpenAPI document', async () => {
    await request(app.getHttpServer()).get('/docs').expect(200);

    const document = await request(app.getHttpServer())
      .get('/docs-json')
      .expect(200);

    expect(document.body.openapi).toBeDefined();
    expect(document.body.paths['/api/v1/status']).toBeDefined();
    expect(document.body.paths['/health']).toBeDefined();
    expect(document.body.paths['/ready']).toBeDefined();
  });
});
