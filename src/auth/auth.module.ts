import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import type { Request } from 'express';
import { limitBy } from '../common/http/guest.middleware.js';
import type { Redis } from 'ioredis';
import { RedisModule } from '../infrastructure/redis/redis.module.js';
import { REDIS } from '../infrastructure/redis/redis.constants.js';
import { RedisThrottlerStorage } from '../infrastructure/redis/redis-throttler.storage.js';
import { BookingMailModule } from '../mail/mail.module.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { AuthController } from './auth.controller.js';
import { AuthService } from './auth.service.js';
import { JwtAuthGuard } from './guards/jwt-auth.guard.js';
import { RolesGuard } from './guards/roles.guard.js';
import { MailOutboxService } from './mail-outbox.service.js';
import { PasswordService } from './password.service.js';
import { SessionService } from './session.service.js';
import { TokenService } from './token.service.js';
import { BffGuard } from '../store/bff.guard.js';

@Module({
  imports: [
    PrismaModule,
    RedisModule,
    BookingMailModule,
    ThrottlerModule.forRootAsync({
      imports: [RedisModule],
      inject: [REDIS, ConfigService],
      useFactory: (redis: Redis, config: ConfigService) => ({
        getTracker: (req) => limitBy(req as Request),
        throttlers: [
          {
            name: 'default',
            ttl: 60_000,
            limit: config.get<number>('THROTTLE_LIMIT') ?? 120,
          },
        ],
        storage: new RedisThrottlerStorage(
          redis,
          `booking-${config.get<string>('NODE_ENV') ?? 'development'}`,
        ),
      }),
    }),
  ],
  controllers: [AuthController],
  providers: [
    AuthService,
    PasswordService,
    TokenService,
    SessionService,
    MailOutboxService,
    BffGuard,
    ThrottlerGuard,
    JwtAuthGuard,
    RolesGuard,
    { provide: APP_GUARD, useExisting: ThrottlerGuard },
    { provide: APP_GUARD, useExisting: JwtAuthGuard },
    { provide: APP_GUARD, useExisting: RolesGuard },
  ],
  exports: [MailOutboxService, PasswordService, TokenService, SessionService],
})
export class AuthModule {}
