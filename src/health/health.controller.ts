import { Controller, Get, Inject, VERSION_NEUTRAL } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import {
  HealthCheck,
  HealthCheckService,
  HealthIndicatorService,
} from '@nestjs/terminus';
import type { Redis } from 'ioredis';
import { SkipThrottle } from '@nestjs/throttler';
import { SkipResponseTransform } from '../common/http/skip-response-transform.decorator.js';
import { Public } from '../auth/decorators/public.decorator.js';
import { REDIS } from '../infrastructure/redis/redis.constants.js';
import { PrismaService } from '../prisma/prisma.service.js';

@ApiTags('health')
@Public()
@SkipThrottle()
@SkipResponseTransform()
@Controller({ version: VERSION_NEUTRAL })
export class HealthController {
  constructor(
    private readonly health: HealthCheckService,
    private readonly indicators: HealthIndicatorService,
    private readonly prisma: PrismaService,
    @Inject(REDIS) private readonly redis: Redis,
  ) {}

  @Get('health')
  @ApiOperation({ summary: 'Liveness probe. Does not check dependencies.' })
  @ApiOkResponse({ description: 'Process is running.' })
  live() {
    return { status: 'ok' };
  }

  @Get('ready')
  @HealthCheck()
  @ApiOperation({
    summary: 'Readiness probe. Checks PostgreSQL and Redis.',
  })
  ready() {
    return this.health.check([
      () =>
        this.indicators
          .check('database')
          .attempt(() => this.prisma.ping())
          .withTimeout('2s'),
      () =>
        this.indicators
          .check('redis')
          .attempt(async () => {
            const pong = await this.redis.ping();
            if (pong !== 'PONG') {
              throw new Error('Redis ping failed');
            }
          })
          .withTimeout('2s'),
    ]);
  }
}
