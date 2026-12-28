import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_FILTER, APP_INTERCEPTOR } from '@nestjs/core';
import { AllExceptionsFilter } from './common/http/all-exceptions.filter.js';
import { TransformResponseInterceptor } from './common/http/transform-response.interceptor.js';
import { validateEnv } from './config/env.validation.js';
import { AccessModule } from './access/access.module.js';
import { JobsModule } from './infrastructure/jobs/jobs.module.js';
import { AuthModule } from './auth/auth.module.js';
import { BookingsModule } from './bookings/bookings.module.js';
import { EventsModule } from './events/events.module.js';
import { InventoryModule } from './inventory/inventory.module.js';
import { HealthModule } from './health/health.module.js';
import { OrganizersModule } from './organizers/organizers.module.js';
import { ObserveModule } from './observe.js';
import { PaymentsModule } from './payments/payments.module.js';
import { PrismaModule } from './prisma/prisma.module.js';
import { StatusModule } from './status/status.module.js';
import { TicketsModule } from './tickets/tickets.module.js';
import { CouponsModule } from './coupons/coupons.module.js';
import { BookingMailModule } from './mail/mail.module.js';
import { NotificationsModule } from './notifications/notifications.module.js';
import { SettlementsModule } from './settlements/settlements.module.js';
import { AdminModule } from './admin/admin.module.js';
import { ReportsModule } from './reports/reports.module.js';
import { MetricsModule } from './metrics/metrics.module.js';
import { MetricsInterceptor } from './metrics/metrics.interceptor.js';
import { StoreModule } from './store/store.module.js';

@Module({
  imports: [
    ObserveModule.forRoot({
      enabled: process.env.NODE_ENV === 'production',
      appKey: process.env.OBSERVE_APP_KEY ?? '',
      appSecret: process.env.OBSERVE_APP_SECRET ?? '',
      serviceId: 'booking-backend',
      http: {
        ignore: ['/health', '/ready'],
      },
    }),
    ConfigModule.forRoot({
      isGlobal: true,
      cache: true,
      envFilePath: [
        `.env.${process.env.NODE_ENV ?? 'development'}.local`,
        `.env.${process.env.NODE_ENV ?? 'development'}`,
        '.env.local',
        '.env',
      ],
      validate: validateEnv,
    }),
    PrismaModule,
    HealthModule,
    MetricsModule,
    StatusModule,
    BookingMailModule,
    JobsModule,
    AuthModule,
    AccessModule,
    OrganizersModule,
    EventsModule,
    InventoryModule,
    BookingsModule,
    PaymentsModule,
    TicketsModule,
    CouponsModule,
    NotificationsModule,
    SettlementsModule,
    AdminModule,
    ReportsModule,
    StoreModule,
  ],
  providers: [
    { provide: APP_FILTER, useClass: AllExceptionsFilter },
    { provide: APP_INTERCEPTOR, useClass: TransformResponseInterceptor },
    { provide: APP_INTERCEPTOR, useClass: MetricsInterceptor },
  ],
})
export class AppModule {}
