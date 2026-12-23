import { Module } from '@nestjs/common';
import { TerminusModule } from '@nestjs/terminus';
import { RedisModule } from '../infrastructure/redis/redis.module.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { HealthController } from './health.controller.js';

@Module({
  imports: [
    TerminusModule.forRoot({ gracefulShutdownTimeoutMs: 2000 }),
    PrismaModule,
    RedisModule,
  ],
  controllers: [HealthController],
})
export class HealthModule {}
