import { Module } from '@nestjs/common';
import { RedisModule } from '../infrastructure/redis/redis.module.js';
import { NotificationsModule } from '../notifications/notifications.module.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { ConsistencyMonitor } from './consistency.monitor.js';
import { MetricsController } from './metrics.controller.js';
import { MetricsService } from './metrics.service.js';

@Module({
  imports: [PrismaModule, RedisModule, NotificationsModule],
  controllers: [MetricsController],
  providers: [MetricsService, ConsistencyMonitor],
  exports: [MetricsService],
})
export class MetricsModule {}
