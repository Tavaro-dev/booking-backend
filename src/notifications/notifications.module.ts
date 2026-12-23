import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { AuthModule } from '../auth/auth.module.js';
import { BookingMailModule } from '../mail/mail.module.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { EventReminderWorker } from './event-reminder.worker.js';
import { JobsController } from './jobs.controller.js';
import { NotificationProcessor } from './notification.processor.js';
import { NOTIFICATIONS_QUEUE } from './notifications.constants.js';
import { NotificationsService } from './notifications.service.js';

@Module({
  imports: [
    PrismaModule,
    AuthModule,
    BookingMailModule,
    BullModule.forRootAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        connection: {
          url: config.getOrThrow<string>('REDIS_URL'),
          maxRetriesPerRequest: null,
        },
        prefix: `booking-${config.get<string>('NODE_ENV') ?? 'development'}`,
      }),
    }),
    BullModule.registerQueue({ name: NOTIFICATIONS_QUEUE }),
  ],
  controllers: [JobsController],
  providers: [
    NotificationsService,
    NotificationProcessor,
    EventReminderWorker,
  ],
  exports: [NotificationsService],
})

export class NotificationsModule {}
