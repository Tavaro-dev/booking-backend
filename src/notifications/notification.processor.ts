import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import type { Job } from 'bullmq';
import { BookingMailService } from '../mail/booking-mail.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  NOTIFICATIONS_QUEUE,
  type NotificationJob,
} from './notifications.constants.js';

@Processor(NOTIFICATIONS_QUEUE)
export class NotificationProcessor extends WorkerHost {
  private readonly logger = new Logger(NotificationProcessor.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly mail: BookingMailService,
  ) {
    super();
  }

  async process(job: Job<NotificationJob>): Promise<void> {
    if (job.data.forceFail) {
      throw new Error('Forced notification failure');
    }

    const notification = await this.prisma.notification.findUnique({
      where: { id: job.data.notificationId },
      include: { user: { select: { email: true, firstName: true } } },
    });
    if (!notification || notification.status === 'SENT') {
      return;
    }

    await this.mail.deliver({
      id: notification.id,
      type: notification.type,
      payload: notification.payload,
      user: notification.user,
    });

    await this.prisma.notification.update({
      where: { id: notification.id },
      data: { status: 'SENT', sentAt: new Date() },
    });
    this.logger.log({ notificationId: notification.id, type: notification.type });
  }
}
