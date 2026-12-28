import { Module } from '@nestjs/common';
import { RedisModule } from '../infrastructure/redis/redis.module.js';
import { PaymentsModule } from '../payments/payments.module.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { StoreModule } from '../store/store.module.js';
import { AdminController } from './admin.controller.js';
import { AdminService } from './admin.service.js';

@Module({
  imports: [PrismaModule, RedisModule, PaymentsModule, StoreModule],
  controllers: [AdminController],
  providers: [AdminService],
})
export class AdminModule {}
