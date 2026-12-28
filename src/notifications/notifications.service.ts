import { setTimeout as wait } from 'node:timers/promises';
import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import type { Queue } from 'bullmq';
import type { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  NOTIFICATIONS_QUEUE,
  type NotificationJob,
} from './notifications.constants.js';

/** How long a request waits for Redis before it goes on without it. */
const QUEUE_WAIT_MS = 1000;
/** An email older than this is no longer worth sending by itself. */
const REQUEUE_FOR_MS = 24 * 60 * 60_000;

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
    delayMs?: number;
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
          payload: input.delayMs
            ? { ...(input.payload as Prisma.InputJsonObject), sendAt: Date.now() + input.delayMs }
            : input.payload,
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

    try {
      await this.addJob(notification.id, input.dedupeKey, input);
      this.logger.log({ type: input.type, dedupeKey: input.dedupeKey });
    } catch (error) {
      // The booking stands without Redis. The email is saved, and requeueLost puts it back in line.
      this.logger.error({
        alert: 'email_not_queued',
        type: input.type,
        dedupeKey: input.dedupeKey,
        reason: error instanceof Error ? error.message : 'unknown',
      });
    }
    return notification;
  }

  private async addJob(
    notificationId: string,
    dedupeKey: string,
    more: { forceFail?: boolean; attempts?: number; delayMs?: number },
  ) {
    const added = this.queue.add(
      'send',
      { notificationId, forceFail: more.forceFail },
      {
        jobId: dedupeKey.replaceAll(':', '_'),
        attempts: more.attempts ?? 5,
        delay: more.delayMs,
        backoff: { type: 'exponential', delay: 1000 },
        removeOnComplete: 100,
        removeOnFail: false,
      },
    );
    // While Redis is away BullMQ waits for it without end. A job added late does no harm: its id is the same.
    const stop = new AbortController();
    try {
      await Promise.race([
        added,
        wait(QUEUE_WAIT_MS, undefined, { signal: stop.signal }).then(() => {
          throw new Error('Redis did not answer');
        }),
      ]);
    } finally {
      stop.abort();
      added.catch(() => undefined);
    }
  }

  /** Emails that were saved but never reached the queue. One still in it, also one that failed, is not added again. */
  async requeueLost(): Promise<void> {
    const rows = await this.prisma.notification.findMany({
      where: {
        status: 'PENDING',
        dedupeKey: { not: null },
        createdAt: { gt: new Date(Date.now() - REQUEUE_FOR_MS), lt: new Date(Date.now() - 60_000) },
      },
      orderBy: { createdAt: 'asc' },
      select: { id: true, dedupeKey: true, payload: true },
      take: 500, // ponytail: oldest 500 a minute; failed ones count too, so page through if that many ever pile up
    });
    for (const row of rows) {
      const { sendAt } = row.payload as { sendAt?: number };
      await this.addJob(row.id, row.dedupeKey!, { delayMs: sendAt ? Math.max(0, sendAt - Date.now()) : undefined });
    }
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
      delayMs?: number;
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
      delayMs: input.delayMs,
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
