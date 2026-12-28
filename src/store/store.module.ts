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
import { InsightsService } from './insights.service.js';
import { GateService } from './gate.service.js';
import { StaffService } from './staff.service.js';
import { StoreService } from './store.service.js';
import { WaitlistService } from './waitlist.service.js';
import { WorkspaceService } from './workspace.service.js';

@Module({
  imports: [PrismaModule, PaymentsModule, AuthModule, RedisModule, BookingMailModule, NotificationsModule],
  controllers: [StoreController],
  providers: [StoreService, StaffService, GateService, InsightsService, WaitlistService, WorkspaceService, BffGuard, GateLiveService, GateLiveGateway],
  exports: [StoreService],
})
export class StoreModule {}
