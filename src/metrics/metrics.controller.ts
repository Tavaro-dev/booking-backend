import {
  Controller,
  Get,
  Header,
  Headers,
  Inject,
  NotFoundException,
  VERSION_NEUTRAL,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiExcludeController } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import { timingSafeEqual } from 'node:crypto';
import type { Redis } from 'ioredis';
import { Public } from '../auth/decorators/public.decorator.js';
import { SkipResponseTransform } from '../common/http/skip-response-transform.decorator.js';
import { REDIS } from '../infrastructure/redis/redis.constants.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { MetricsService } from './metrics.service.js';

@ApiExcludeController()
@Public()
@SkipThrottle()
@SkipResponseTransform()
@Controller({ version: VERSION_NEUTRAL })
export class MetricsController {
  constructor(
    private readonly metrics: MetricsService,
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
    private readonly config: ConfigService,
    @Inject(REDIS) private readonly redis: Redis,
  ) {}

  @Get('metrics')
  @Header('Content-Type', 'text/plain; version=0.0.4')
  async scrape(@Headers('authorization') authorization?: string) {
    this.requireMetricsToken(authorization);
    const extra: string[] = [
      '# HELP booking_dependency_up Dependency health (1 up, 0 down)',
      '# TYPE booking_dependency_up gauge',
    ];
    extra.push(
      `booking_dependency_up{dependency="database"} ${await this.dbUp()}`,
    );
    extra.push(
      `booking_dependency_up{dependency="redis"} ${await this.redisUp()}`,
    );
    extra.push(
      '# HELP booking_queue_jobs Notification queue depth by state',
      '# TYPE booking_queue_jobs gauge',
    );
    try {
      const counts = await this.notifications.queueCounts();
      for (const [state, value] of Object.entries(counts)) {
        extra.push(`booking_queue_jobs{state="${state}"} ${value}`);
      }
    } catch {
      extra.push('booking_queue_jobs{state="failed"} -1');
    }
    return this.metrics.render(extra);
  }

  private requireMetricsToken(authorization: string | undefined) {
    const expected = this.config.get<string>('METRICS_TOKEN');
    const production = this.config.get<string>('NODE_ENV') === 'production';
    if (!expected) {
      if (production) {
        throw new NotFoundException();
      }
      return;
    }
    const given = authorization?.startsWith('Bearer ')
      ? authorization.slice(7).trim()
      : '';
    const a = Buffer.from(given);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      throw new NotFoundException();
    }
  }

  private async dbUp(): Promise<number> {
    try {
      await this.prisma.ping();
      return 1;
    } catch {
      return 0;
    }
  }

  private async redisUp(): Promise<number> {
    try {
      return (await this.redis.ping()) === 'PONG' ? 1 : 0;
    } catch {
      return 0;
    }
  }
}
