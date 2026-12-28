import {
  Injectable,
  type OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JobsService } from '../infrastructure/jobs/jobs.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { NotificationsService } from './notifications.service.js';

@Injectable()
export class EventReminderWorker implements OnModuleInit {

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
    private readonly config: ConfigService,
    private readonly jobs: JobsService,
  ) {}

  onModuleInit(): void {
    const interval = this.config.getOrThrow<number>('EVENT_REMINDER_INTERVAL_MS');
    this.jobs.every(interval, 'reminders', () => this.enqueueDueReminders());
    this.jobs.every(interval, 'lost-emails', () => this.notifications.requeueLost());
  }


  /** One email per booking, the day before its date. Most guests have no account, so this goes by booking. */
  async enqueueDueReminders(): Promise<number> {
    const day = 24 * 60 * 60 * 1000;
    const soon = { gt: new Date(), lte: new Date(Date.now() + day) };
    const bookings = await this.prisma.booking.findMany({
      where: {
        status: 'CONFIRMED',
        event: { status: 'PUBLISHED' },
        OR: [
          { slot: { startsAt: soon } },
          { slotId: null, event: { startsAt: soon } },
        ],
      },
      select: {
        id: true,
        userId: true,
        buyerEmail: true,
        confirmedAt: true,
        slot: { select: { startsAt: true } },
        event: { select: { startsAt: true } },
      },
    });
    const key = (id: string) => `event-reminder:${id}`;
    const sent = await this.prisma.notification.findMany({
      where: { dedupeKey: { in: bookings.map((booking) => key(booking.id)) } },
      select: { dedupeKey: true },
    });
    const done = new Set(sent.map((row) => row.dedupeKey));
    const due = bookings.filter((booking) => {
      const startsAt = booking.slot?.startsAt ?? booking.event.startsAt;
      // Someone who booked in the last day has only just had their tickets.
      const early = (booking.confirmedAt?.getTime() ?? 0) <= startsAt.getTime() - day;
      return early && (booking.buyerEmail || booking.userId) && !done.has(key(booking.id));
    });
    for (const booking of due) {
      await this.notifications.enqueueBooking(booking, {
        type: 'event.reminder',
        dedupeKey: key(booking.id),
        payload: {},
      });
    }
    return due.length;
  }
}
