import { Inject, Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Redis } from 'ioredis';
import { REDIS } from '../redis/redis.constants.js';

/** Runs work again and again: never twice at once here, and on one server at a time when there are several. */
@Injectable()
export class JobsService implements OnModuleDestroy {
  private readonly logger = new Logger(JobsService.name);
  private readonly timers: NodeJS.Timeout[] = [];
  private readonly busy = new Set<string>();

  constructor(
    private readonly config: ConfigService,
    @Inject(REDIS) private readonly redis: Redis,
  ) {}

  /** `everywhere`: each server does this for itself, whatever WORKERS_ENABLED says. */
  every(ms: number, name: string, work: () => Promise<unknown>, everywhere = false): void {
    if (this.config.get<string>('NODE_ENV') === 'test' || (!everywhere && this.config.get<string>('WORKERS_ENABLED') === 'false')) {
      return;
    }
    const timer = setInterval(() => void this.run(ms, name, work, everywhere), ms);
    timer.unref();
    this.timers.push(timer);
  }

  /** One round. False when it was somebody else's turn. */
  async run(ms: number, name: string, work: () => Promise<unknown>, everywhere = false): Promise<boolean> {
    if (this.busy.has(name)) {
      return false;
    }
    this.busy.add(name);
    try {
      // ponytail: one round per interval, not a lock for the whole round. Each job can stand a second server starting while a very long one still runs.
      if (!everywhere && !(await this.mine(name, ms))) {
        return false;
      }
      await work();
      return true;
    } catch (error) {
      this.logger.warn({ job: name, reason: error instanceof Error ? error.message : 'Job failed' });
      return true;
    } finally {
      this.busy.delete(name);
    }
  }

  private async mine(name: string, ms: number): Promise<boolean> {
    try {
      const key = `job:${this.config.get<string>('NODE_ENV') ?? 'development'}:${name}`;
      return (await this.redis.set(key, '1', 'PX', Math.floor(ms * 0.9), 'NX')) === 'OK';
    } catch {
      return true; // without Redis every server does it: twice is safe, never is not
    }
  }

  onModuleDestroy(): void {
    this.timers.forEach((timer) => clearInterval(timer));
  }
}
