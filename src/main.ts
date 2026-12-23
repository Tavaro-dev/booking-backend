import { ConsoleLogger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { WsAdapter } from '@nestjs/platform-ws';
import { AppModule } from './app.module.js';
import { configureApp } from './app.setup.js';
import { ObserveInstrument } from './observe.js';

async function bootstrap() {
  const isProduction = process.env.NODE_ENV === 'production';
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    rawBody: true,
    instrument: ObserveInstrument,
    logger: new ConsoleLogger({
      json: isProduction,
      logLevels: isProduction
        ? ['log', 'warn', 'error', 'fatal']
        : ['log', 'warn', 'error', 'fatal', 'debug', 'verbose'],
      redact: [
        'password',
        'authorization',
        'cookie',
        'refreshToken',
        'accessToken',
        'token',
      ],
    }),
  });

  configureApp(app);
  app.useWebSocketAdapter(new WsAdapter(app));
  app.enableShutdownHooks();

  const config = app.get(ConfigService);
  const port = config.get<number>('PORT') ?? 3000;
  const host = config.get<string>('HOST') ?? '0.0.0.0';
  await app.listen(port, host);
  const server = app.getHttpServer();
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;
}

await bootstrap();
