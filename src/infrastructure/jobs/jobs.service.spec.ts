import { JobsService } from './jobs.service.js';

/** Servers that share one Redis, or none that works. */
function servers(redis?: object) {
  const held = new Set<string>();
  const shared = redis ?? { set: (key: string) => Promise.resolve(held.has(key) ? null : (held.add(key), 'OK')) };
  const one = () => new JobsService({ get: () => undefined } as never, shared as never);
  return [one(), one()];
}

describe('background jobs', () => {
  it('run on one server at a time', async () => {
    const [a, b] = servers();
    const work = vi.fn(() => Promise.resolve());
    expect([await a.run(1000, 'x', work), await b.run(1000, 'x', work)]).toEqual([true, false]);
    expect(work).toHaveBeenCalledTimes(1);
    expect(await b.run(1000, 'x', work, true)).toBe(true); // one for every server
  });

  it('never start again while the last round is still going', async () => {
    const [a] = servers({ set: () => Promise.resolve('OK') });
    let finish = () => {};
    const slow = a.run(1000, 'x', () => new Promise<void>((done) => { finish = done; }));
    await new Promise((r) => setImmediate(r));
    expect(await a.run(1000, 'x', () => Promise.resolve())).toBe(false);
    finish();
    await slow;
    expect(await a.run(1000, 'x', () => Promise.resolve())).toBe(true);
  });

  it('go on without Redis, and after a round that failed', async () => {
    const [a] = servers({ set: () => Promise.reject(new Error('down')) });
    vi.spyOn((a as unknown as { logger: { warn: () => void } }).logger, 'warn').mockImplementation(() => undefined);
    await a.run(1000, 'x', () => Promise.reject(new Error('oops')));
    const work = vi.fn(() => Promise.resolve());
    expect(await a.run(1000, 'x', work)).toBe(true);
    expect(work).toHaveBeenCalled();
  });
});
