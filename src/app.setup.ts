import {
  ValidationPipe,
  VersioningType,
  type INestApplication,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import { guestMiddleware } from './common/http/guest.middleware.js';
import { NoNulPipe } from './common/http/no-nul.pipe.js';
import { requestIdMiddleware } from './common/http/request-id.middleware.js';

export function configureApp(app: INestApplication): void {
  const config = app.get(ConfigService);
  const expressApp = app as NestExpressApplication;

  expressApp.disable('x-powered-by');
  expressApp.use(
    helmet({
      contentSecurityPolicy:
        config.get<string>('NODE_ENV') === 'production' ? undefined : false,
    }),
  );
  expressApp.use(requestIdMiddleware);
  expressApp.use(cookieParser());
  expressApp.set('trust proxy', 1);
  expressApp.use(guestMiddleware(config.get<string>('BFF_INTERNAL_KEY')));

  app.setGlobalPrefix('api', { exclude: ['health', 'ready', 'metrics'] });
  app.enableVersioning({
    type: VersioningType.URI,
    defaultVersion: '1',
  });

  app.useGlobalPipes(
    new NoNulPipe(),
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      transformOptions: { enableImplicitConversion: false },
    }),
  );

  const origins = (config.get<string>('CORS_ORIGINS') ?? '')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);

  app.enableCors({
    origin: origins,
    credentials: true,
  });

  const swaggerEnabled =
    config.get<string>('NODE_ENV') === 'production'
      ? 'false'
      : (config.get<string>('SWAGGER_ENABLED') ?? 'true');

  if (swaggerEnabled === 'true') {
    const swaggerConfig = new DocumentBuilder()
      .setTitle('Booking Backend API')
      .setDescription(
        'Event ticket booking API. Auth, catalog, inventory, bookings, payments, tickets, check-in, coupons, refunds, settlements, notifications, admin, reports, and production metrics are available. Liveness, readiness, and Prometheus metrics are unprefixed.',
      )
      .setVersion('1.0')
      .addBearerAuth()
      .build();

    const documentFactory = () => {
      const document = SwaggerModule.createDocument(app, swaggerConfig);
      document.paths['/docs-json'] = {
        get: {
          summary: 'OpenAPI document',
          responses: { '200': { description: 'The OpenAPI document' } },
        },
      };
      return document;
    };

    SwaggerModule.setup('docs', app, documentFactory, {
      jsonDocumentUrl: 'docs-json',
    });
  }
}
