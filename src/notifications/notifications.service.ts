import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import type { Queue } from 'bullmq';
import type { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  NOTIFICATIONS_QUEUE,
  type NotificationJob,
} from './notifications.constants.js';

@Injectable()
export class NotificationsService {
  private readonly logger = new Logger(NotificationsService.name);

  constructor(
    private readonly prisma: PrismaService,
    @InjectQueue(NOTIFICATIONS_QUEUE)
    private readonly queue: Queue<NotificationJob>,
  ) {}

  async enqueue(input: {
    userId?: string | null;
    type: string;
    dedupeKey: string;
    payload: Prisma.InputJsonValue;
    forceFail?: boolean;
    attempts?: number;
  }) {
    const existing = await this.prisma.notification.findUnique({
      where: { dedupeKey: input.dedupeKey },
    });
    if (existing) {
      return existing;
    }

    let notification;
    try {
      notification = await this.prisma.notification.create({
        data: {
          userId: input.userId ?? null,
          type: input.type,
          channel: 'EMAIL',
          status: 'PENDING',
          payload: input.payload,
          dedupeKey: input.dedupeKey,
        },
      });
    } catch (error) {
      if (this.isUniqueViolation(error)) {
        return this.prisma.notification.findUniqueOrThrow({
          where: { dedupeKey: input.dedupeKey },
        });
      }
      throw error;
    }

    await this.queue.add(
      'send',
      { notificationId: notification.id, forceFail: input.forceFail },
      {
        jobId: input.dedupeKey.replaceAll(':', '_'),
        attempts: input.attempts ?? 5,
        backoff: { type: 'exponential', delay: 1000 },
        removeOnComplete: 100,
        removeOnFail: false,
      },
    );
    this.logger.log({ type: input.type, dedupeKey: input.dedupeKey });
    return notification;
  }

  async enqueueBooking(
    booking: {
      id: string;
      userId: string | null;
      buyerEmail?: string | null;
    },
    input: {
      type: string;
      dedupeKey: string;
      payload: Record<string, unknown>;
      forceFail?: boolean;
      attempts?: number;
    },
  ) {
    let to = booking.buyerEmail?.trim().toLowerCase() ?? '';
    if (!to && booking.userId) {
      const user = await this.prisma.user.findUnique({
        where: { id: booking.userId },
        select: { email: true },
      });
      to = user?.email ?? '';
    }
    if (!to) {
      this.logger.warn({
        bookingId: booking.id,
        type: input.type,
        reason: 'missing_recipient',
      });
      return null;
    }

    return this.enqueue({
      userId: booking.userId,
      type: input.type,
      dedupeKey: input.dedupeKey,
      payload: {
        ...input.payload,
        bookingId: booking.id,
        to,
      },
      forceFail: input.forceFail,
      attempts: input.attempts,
    });
  }

  queueCounts() {
    return this.queue.getJobCounts('waiting', 'active', 'failed', 'delayed');
  }

  async listFailed() {
    const jobs = await this.queue.getFailed(0, 50);
    return jobs.map((job) => ({
      id: job.id,
      name: job.name,
      attemptsMade: job.attemptsMade,
      failedReason: job.failedReason,
      data: job.data,
    }));
  }

  async retryFailed(jobId: string) {
    const job = await this.queue.getJob(jobId);
    if (!job) {
      return null;
    }
    const state = await job.getState();
    if (state !== 'failed') {
      return { id: job.id, retried: false, state };
    }
    if (job.data.forceFail) {
      await job.updateData({ ...job.data, forceFail: false });
    }
    await job.retry();
    return { id: job.id, retried: true };
  }

  private isUniqueViolation(error: unknown): boolean {
    return (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      (error as { code?: string }).code === 'P2002'
    );
  }
}
