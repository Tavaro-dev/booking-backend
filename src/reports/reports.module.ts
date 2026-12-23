import { Module } from '@nestjs/common';
import { RedisModule } from '../infrastructure/redis/redis.module.js';
import { OrganizersModule } from '../organizers/organizers.module.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { ReportsController } from './reports.controller.js';
import { ReportsService } from './reports.service.js';

@Module({
  imports: [PrismaModule, RedisModule, OrganizersModule],
  controllers: [ReportsController],
  providers: [ReportsService],
})
export class ReportsModule {}
