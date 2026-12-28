import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service.js';
import { JobsService } from './jobs.service.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** Removes what nobody needs any more. Bookings, payments and customers are never touched here. */
@Injectable()
export class CleanupService implements OnModuleInit {
  private readonly logger = new Logger(CleanupService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly jobs: JobsService,
  ) {}

  onModuleInit(): void {
    this.jobs.every(HOUR, 'cleanup', () => this.clean());
  }

  async clean() {
    const ago = (ms: number) => new Date(Date.now() - ms);
    const { prisma } = this;
    const [sessions, codes, messages, addresses, photos] = [
      await prisma.authSession.deleteMany({ where: { OR: [{ expiresAt: { lt: ago(30 * DAY) } }, { revokedAt: { lt: ago(30 * DAY) } }] } }),
      await prisma.authToken.deleteMany({ where: { expiresAt: { lt: ago(7 * DAY) } } }),
      // Razorpay stops repeating a message long before this. What it changed is in payments and refunds.
      await prisma.paymentWebhookEvent.deleteMany({ where: { processedAt: { lt: ago(90 * DAY) } } }),
      // Only for the limit on unpaid holds.
      await prisma.booking.updateMany({ where: { holdIp: { not: null }, createdAt: { lt: ago(2 * DAY) } }, data: { holdIp: null } }),
      // A day, as a new event saves its photo first.
      await prisma.eventImage.deleteMany({ where: { createdAt: { lt: ago(DAY) }, events: { none: {} } } }),
    ].map((row) => row.count);
    const removed = { sessions, codes, messages, addresses, photos };
    if (Object.values(removed).some(Boolean)) {
      this.logger.log(removed);
    }
    return removed;
  }
}
