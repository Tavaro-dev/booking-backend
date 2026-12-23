import { Redis } from 'ioredis';

const redis = new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379', {
  maxRetriesPerRequest: 1,
});

const keys = await redis.keys('booking-test:throttle:*');
if (keys.length > 0) {
  await redis.del(...keys);
}
await redis.quit();
