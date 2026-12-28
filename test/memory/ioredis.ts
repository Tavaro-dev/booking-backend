import { EventEmitter } from 'node:events';

/**
 * Stands in for Redis in `npm run test:regression`, so the suite needs only Postgres.
 * Only what the app and its tests use. `npm run test:e2e` still checks against a real Redis.
 */
type Entry = { value: string; until: number };
const data = new Map<string, Entry>();
const everyone = new Set<Redis>();

const live = (key: string) => {
  const entry = data.get(key);
  if (entry && entry.until <= Date.now()) {
    data.delete(key);
    return undefined;
  }
  return entry;
};

export class Redis extends EventEmitter {
  private readonly channels = new Set<string>();

  constructor(..._args: unknown[]) {
    super();
    everyone.add(this);
  }

  duplicate() {
    return new Redis();
  }
  ping() {
    return Promise.resolve('PONG');
  }
  get(key: string) {
    return Promise.resolve(live(key)?.value ?? null);
  }
  set(key: string, value: string, ...args: (string | number)[]) {
    if (args.includes('NX') && live(key)) {
      return Promise.resolve(null);
    }
    const after = (unit: string) => Number(args[args.indexOf(unit) + 1]);
    const ttl = args.includes('EX')
      ? after('EX') * 1000
      : args.includes('PX')
        ? after('PX')
        : Infinity;
    data.set(key, { value: String(value), until: Date.now() + ttl });
    return Promise.resolve('OK');
  }
  del(...keys: string[]) {
    return Promise.resolve(keys.filter((key) => data.delete(key)).length);
  }
  incr(key: string) {
    const was = live(key);
    const value = Number(was?.value ?? 0) + 1;
    data.set(key, { value: String(value), until: was?.until ?? Infinity });
    return Promise.resolve(value);
  }
  pexpire(key: string, ms: number) {
    const entry = live(key);
    if (entry) entry.until = Date.now() + ms;
    return Promise.resolve(entry ? 1 : 0);
  }
  pttl(key: string) {
    const entry = live(key);
    return Promise.resolve(
      !entry ? -2 : entry.until === Infinity ? -1 : entry.until - Date.now(),
    );
  }
  keys(pattern: string) {
    const start = pattern.replace(/\*$/, '');
    return Promise.resolve([...data.keys()].filter((key) => live(key) && key.startsWith(start)));
  }
  /** The rate limiter's script is the only one: count a hit, and start the clock on the first. */
  async eval(script: string, _count: number, key: string, ttl: string) {
    if (!script.includes("'INCR'")) {
      throw new Error('test/memory/ioredis.ts does not know this script');
    }
    const hits = await this.incr(key);
    if (hits === 1) {
      data.get(key)!.until = Date.now() + Number(ttl);
    }
    return [hits, await this.pttl(key)];
  }
  subscribe(channel: string) {
    this.channels.add(channel);
    return Promise.resolve(1);
  }
  publish(channel: string, payload: string) {
    const heard = [...everyone].filter((one) => one.channels.has(channel));
    heard.forEach((one) => one.emit('message', channel, payload));
    return Promise.resolve(heard.length);
  }
  quit() {
    everyone.delete(this);
    return Promise.resolve('OK');
  }
  disconnect() {
    everyone.delete(this);
  }
}

export default Redis;
