import type { Redis } from 'ioredis';
import type { ThrottlerStorage } from '@nestjs/throttler';

type ThrottlerStorageRecord = {
  totalHits: number;
  timeToExpire: number;
  isBlocked: boolean;
  timeToBlockExpire: number;
};

const INCREMENT_LUA = `
local hits = redis.call('INCR', KEYS[1])
if hits == 1 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
end
local ttl = redis.call('PTTL', KEYS[1])
return {hits, ttl}
`;

export class RedisThrottlerStorage implements ThrottlerStorage {
  private readonly here = new Map<string, { hits: number; until: number }>();

  constructor(
    private readonly redis: Redis,
    private readonly prefix: string,
  ) {}

  async increment(
    key: string,
    ttl: number,
    limit: number,
    blockDuration: number,
    throttlerName: string,
  ): Promise<ThrottlerStorageRecord> {
    const redisKey = `${this.prefix}:throttle:${throttlerName}:${key}`;
    const blockKey = `${redisKey}:block`;
    try {
      const blockedTtl = await this.redis.pttl(blockKey);
      if (blockedTtl > 0) {
        return {
          totalHits: limit + 1,
          timeToExpire: Math.ceil(blockedTtl / 1000),
          isBlocked: true,
          timeToBlockExpire: Math.ceil(blockedTtl / 1000),
        };
      }

      const result = (await this.redis.eval(
        INCREMENT_LUA,
        1,
        redisKey,
        String(ttl),
      )) as [number, number];
      const totalHits = Number(result[0]);
      const timeToExpire = Math.max(0, Math.ceil(Number(result[1]) / 1000));
      const isBlocked = totalHits > limit;
      if (isBlocked && blockDuration > 0) {
        await this.redis.set(blockKey, '1', 'PX', blockDuration);
      }
      return {
        totalHits,
        timeToExpire,
        isBlocked,
        timeToBlockExpire: isBlocked
          ? Math.ceil(Math.max(blockDuration, 0) / 1000)
          : 0,
      };
    } catch {
      return this.countHere(redisKey, ttl, limit);
    }
  }

  /** Without Redis each server counts for itself: login and booking keep working, and so do their limits. */
  private countHere(key: string, ttl: number, limit: number): ThrottlerStorageRecord {
    const now = Date.now();
    if (this.here.size > 10_000) {
      for (const [old, { until }] of this.here) if (until <= now) this.here.delete(old);
    }
    let row = this.here.get(key);
    if (!row || row.until <= now) {
      row = { hits: 0, until: now + ttl };
      this.here.set(key, row);
    }
    row.hits += 1;
    const seconds = Math.ceil((row.until - now) / 1000);
    const isBlocked = row.hits > limit;
    return { totalHits: row.hits, timeToExpire: seconds, isBlocked, timeToBlockExpire: isBlocked ? seconds : 0 };
  }
}
