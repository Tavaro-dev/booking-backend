import {
  Injectable,
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service.js';
import { NotificationsService } from './notifications.service.js';

@Injectable()
export class EventReminderWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(EventReminderWorker.name);
  private timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
    private readonly config: ConfigService,
  ) {}

  onModuleInit(): void {
    if (
      this.config.get<string>('NODE_ENV') === 'test' ||
      this.config.get<string>('WORKERS_ENABLED') === 'false'
    ) {
      return;
    }
    const interval = this.config.getOrThrow<number>(
      'EVENT_REMINDER_INTERVAL_MS',
    );
    this.timer = setInterval(() => {
      void this.enqueueDueReminders().catch((error: unknown) => {
        this.logger.warn(
          error instanceof Error ? error.message : 'Reminder enqueue failed',
        );
      });
    }, interval);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.timer) {
      clearInterval(this.timer);
    }
  }

  async enqueueDueReminders(): Promise<number> {
    const now = new Date();
    const horizon = new Date(now.getTime() + 24 * 60 * 60 * 1000);
    const events = await this.prisma.event.findMany({
      where: {
        status: 'PUBLISHED',
        startsAt: { gt: now, lte: horizon },
      },
      select: { id: true, title: true, startsAt: true },
      take: 20,
    });

    let queued = 0;
    for (const event of events) {
      const tickets = await this.prisma.ticket.findMany({
        where: { eventId: event.id, status: { in: ['VALID', 'CHECKED_IN'] } },
        select: { userId: true },
        distinct: ['userId'],
      });
      for (const ticket of tickets) {
        if (!ticket.userId) {
          continue;
        }
        await this.notifications.enqueue({
          userId: ticket.userId,
          type: 'event.reminder',
          dedupeKey: `event-reminder:${event.id}:${ticket.userId}`,
          payload: {
            eventId: event.id,
            title: event.title,
            startsAt: event.startsAt.toISOString(),
          },
        });
        queued += 1;
      }
    }
    return queued;
  }
}
