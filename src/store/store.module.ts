import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { RedisModule } from '../infrastructure/redis/redis.module.js';
import { BookingMailModule } from '../mail/mail.module.js';
import { NotificationsModule } from '../notifications/notifications.module.js';
import { PaymentsModule } from '../payments/payments.module.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { BffGuard } from './bff.guard.js';
import { GateLiveGateway } from './gate-live.gateway.js';
import { GateLiveService } from './gate-live.service.js';
import { StoreController } from './store.controller.js';
import { StoreService } from './store.service.js';

@Module({
  imports: [PrismaModule, PaymentsModule, AuthModule, RedisModule, BookingMailModule, NotificationsModule],
  controllers: [StoreController],
  providers: [StoreService, BffGuard, GateLiveService, GateLiveGateway],
})
export class StoreModule {}
