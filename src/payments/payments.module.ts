import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { BookingsModule } from '../bookings/bookings.module.js';
import { NotificationsModule } from '../notifications/notifications.module.js';
import { RedisModule } from '../infrastructure/redis/redis.module.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { MockPaymentGateway } from './mock-payment.gateway.js';
import { PAYMENT_GATEWAY } from './payment-gateway.js';
import { PaymentsController } from './payments.controller.js';
import { PaymentsService } from './payments.service.js';
import { RazorpayGateway } from './razorpay.gateway.js';
import { RefundRetryWorker } from './refund-retry.worker.js';

@Module({
  imports: [PrismaModule, RedisModule, BookingsModule, NotificationsModule],
  controllers: [PaymentsController],
  providers: [
    PaymentsService,
    RefundRetryWorker,
    MockPaymentGateway,
    RazorpayGateway,
    {
      provide: PAYMENT_GATEWAY,
      inject: [ConfigService, MockPaymentGateway, RazorpayGateway],
      useFactory: (
        config: ConfigService,
        mock: MockPaymentGateway,
        razorpay: RazorpayGateway,
      ) =>
        config.get<string>('PAYMENTS_MODE') === 'razorpay' ? razorpay : mock,
    },
  ],
  exports: [PaymentsService],
})
export class PaymentsModule {}
