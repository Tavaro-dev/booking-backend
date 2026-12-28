import { Global, Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module.js';
import { RedisModule } from '../redis/redis.module.js';
import { CleanupService } from './cleanup.service.js';
import { JobsService } from './jobs.service.js';

@Global()
@Module({
  imports: [RedisModule, PrismaModule],
  providers: [JobsService, CleanupService],
  exports: [JobsService],
})
export class JobsModule {}
