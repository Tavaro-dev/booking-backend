import { defineConfig, mergeConfig } from 'vitest/config';
import e2e from './vitest.config.e2e.js';

if (!process.env.E2E_DATABASE_URL) throw new Error('Set E2E_DATABASE_URL to a throwaway database: these tests write to it.');

const memory = (name: string) =>
  new URL(`./test/memory/${name}.ts`, import.meta.url).pathname.replace(/^\/(?=[A-Za-z]:)/, '').replaceAll('%20', ' ');

/**
 * Every feature, through the real API and a real Postgres, with Redis and the job queue kept in memory.
 * Set E2E_DATABASE_URL to a throwaway database: the tests write to it.
 */
export default mergeConfig(
  e2e,
  defineConfig({
    resolve: { alias: { ioredis: memory('ioredis'), bullmq: memory('bullmq') } },
    test: { server: { deps: { inline: ['@nestjs/bullmq'] } } },
  }),
);
