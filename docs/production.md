# Production operations

This document covers deployment, backup, monitoring, and the capacity limits measured for this service. It does not claim that the API is ready for a million concurrent users.

## Runtime

- Node.js 20+ (the container image uses Node 24)
- PostgreSQL 16
- Redis 7
- `NODE_ENV=production`
- Secrets from the environment or a secret manager. Do not ship `.env`.

Required production variables: `DATABASE_URL`, `REDIS_URL`, `CORS_ORIGINS`, `JWT_ACCESS_SECRET`, `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET`, `TICKET_TOKEN_SECRET`, `SMTP_URL`, `MAIL_FROM`.

`PAYMENTS_MODE` defaults to `razorpay` in production. Wildcard CORS is rejected.

## Deploy

1. Build once: `npm ci && npx prisma generate && npm run build`.
2. Apply migrations as a release step, not from every replica: `npx prisma migrate deploy`.
3. Seed roles and the first admin with `node dist/cli/bootstrap.js`. Do not run the local `prisma db seed` in production.
4. Start with `npm run start:prod` (`node dist/main.js`). Coolify can run all three with `npm run start:release`.
5. Point the load balancer at `/health` (liveness) and `/ready` (PostgreSQL + Redis).
6. Keep idle connections longer than the load balancer. The process sets `keepAliveTimeout=65s` and `headersTimeout=66s`.
7. Send `SIGTERM` and wait for Nest shutdown hooks to close HTTP, Prisma, Redis, and BullMQ.

Docker is optional. A `Dockerfile` is included. This workstation uses Homebrew PostgreSQL and Redis because the Docker CLI is not installed.

### Horizontal scaling

- PostgreSQL remains the source of truth for inventory, bookings, and payments.
- Redis holds rate-limit counters, catalog cache, availability cache, dashboard cache, and the BullMQ queue.
- Run `WORKERS_ENABLED=true` on one replica (or a dedicated worker process) so booking expiry and event reminders are not duplicated.
- Extra API replicas should set `WORKERS_ENABLED=false`.
- `DATABASE_POOL_MAX` defaults to 10 per process. Total connections ≈ replicas × pool size, and must stay under the database `max_connections`.

## Security controls

- Helmet security headers. Swagger CSP is disabled outside production.
- Explicit CORS origins.
- Global JWT and role guards. Public routes are marked `@Public()`.
- Redis-backed rate limits: default 120 requests/minute, login/register/reset 5/minute, booking create 20/minute, payment verify 30/minute, ticket verify and check-in scan 60/minute.
- Razorpay webhooks skip throttling and verify HMAC over the raw body.
- Passwords use Argon2id. Refresh tokens are stored as SHA-256 hashes.
- Ticket QR tokens are stored as SHA-256 hashes and AES-GCM ciphertext.
- Request bodies are validated with a whitelist `ValidationPipe`. Cover images are URLs; files are not stored in PostgreSQL.
- SQL goes through Prisma or parameterized `$queryRaw`. Inventory reservation uses `SELECT … FOR UPDATE`.

## Observability

| Signal | Location |
| --- | --- |
| Request ID | `X-Request-Id` / response `meta.requestId` |
| JSON logs | stdout when `NODE_ENV=production` |
| Liveness | `GET /health` |
| Readiness | `GET /ready` |
| Metrics | `GET /metrics` (Prometheus text) |
| Failed jobs | `GET /api/v1/admin/jobs/failed` |
| Payment failure alert | log field `alert=payment_failure` |
| Booking inconsistency alert | log field `alert=booking_inconsistency` |
| Audit log | `audit_logs` for admin actions, payment capture, and refunds |

NestJS Observe sends telemetry only after `OBSERVE_APP_KEY` is set (`npx @nestjs/observe link`).

## Backup and restore

```bash
npm run backup
npm run restore:check
```

`scripts/backup.sh` writes a custom-format `pg_dump` under `backups/`. `scripts/restore-check.sh` restores that dump into `booking_restore_check`, compares row counts, then drops the scratch database. It never restores over the live `booking` database.

Schedule dumps with the platform cron or `pg_dump` equivalent. Keep Redis AOF if you need queue durability; booking state is recovered from PostgreSQL.

## Dependency audit

`npm audit --omit=dev` currently reports high findings in Prisma CLI transitive packages (`effect`, `mysql2`). The suggested force fix downgrades Prisma to 6 and is not applied. Track Prisma 7 patch releases instead.

## Load testing

```bash
# Start a dedicated process with elevated rate limits so k6 measures the app, not the per-IP throttle.
PORT=3010 THROTTLE_LIMIT=100000 AUTH_THROTTLE_LIMIT=100000 \
  BOOKING_THROTTLE_LIMIT=100000 PAYMENT_VERIFY_THROTTLE_LIMIT=100000 \
  CHECKIN_THROTTLE_LIMIT=100000 npm run start:prod

BASE_URL=http://127.0.0.1:3010 npm run load:k6
```

Production keeps the lower throttle values. See [load-test.md](load-test.md) for the measured numbers from this environment.

## Remaining risks

- Single-region PostgreSQL and Redis. Failover is an infrastructure concern.
- Catalog cache can lag inventory by up to `EVENT_CACHE_TTL_SECONDS` (default 15). Availability has its own cache; booking still locks rows in PostgreSQL.
- Rate-limit storage fails open if Redis is down, so a Redis outage weakens brute-force protection while `/ready` fails.
- Mock payments must never be enabled in production.
- In-process metrics counters reset on restart. Scrape all replicas.
- Measured capacity is from one local process, not a production cluster.
- Local seed data currently has four `REFUNDED` bookings whose inventory reservations are still `CONFIRMED` and `sold_quantity=4`. `/metrics` reports that as a booking inconsistency until the rows are repaired.
