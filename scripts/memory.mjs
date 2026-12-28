// Puts the tests' in-memory Redis and job queue in place of the real ones, for `npm run start:local` on a computer without Redis.
import { registerHooks } from 'node:module';

registerHooks({
  resolve: (name, context, next) =>
    name === 'ioredis' || name === 'bullmq'
      ? { url: new URL(`../test/memory/${name}.ts`, import.meta.url).href, shortCircuit: true }
      : next(name, context),
});
