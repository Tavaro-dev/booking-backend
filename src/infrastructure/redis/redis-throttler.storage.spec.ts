import { RedisThrottlerStorage } from './redis-throttler.storage.js';

describe('rate limits without Redis', () => {
  const down = { pttl: () => Promise.reject(new Error('down')) };

  it('still count, for each person apart, and start afresh when the time is up', async () => {
    vi.useFakeTimers();
    const limits = new RedisThrottlerStorage(down as never, 'test');
    const hit = (who: string) => limits.increment(who, 60_000, 2, 0, 'default');
    expect([await hit('a'), await hit('a'), await hit('a')].map((x) => x.isBlocked)).toEqual([false, false, true]);
    expect(await hit('b')).toMatchObject({ isBlocked: false, totalHits: 1 });
    vi.advanceTimersByTime(60_001);
    expect((await hit('a')).isBlocked).toBe(false);
    vi.useRealTimers();
  });
});
