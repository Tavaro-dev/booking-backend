import { Module } from '@nestjs/common';
import { RedisModule } from '../infrastructure/redis/redis.module.js';
import { InventoryModule } from '../inventory/inventory.module.js';
import { CouponsModule } from '../coupons/coupons.module.js';
import { NotificationsModule } from '../notifications/notifications.module.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { TicketsModule } from '../tickets/tickets.module.js';
import { BookingExpiryWorker } from './booking-expiry.worker.js';
import { BookingsController } from './bookings.controller.js';
import { BookingsService } from './bookings.service.js';

@Module({
  imports: [
    PrismaModule,
    RedisModule,
    InventoryModule,
    TicketsModule,
    CouponsModule,
    NotificationsModule,
  ],
  controllers: [BookingsController],
  providers: [BookingsService, BookingExpiryWorker],
  exports: [BookingsService],
})
export class BookingsModule {}
