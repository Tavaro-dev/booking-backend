# Booking Backend

Production-oriented NestJS API for event ticket booking. This repository is a modular monolith.

## Current status: Phase 9

Phases 0–8 remain in place. Phase 9 adds production security, performance, and operations:

- Helmet headers, Redis-backed rate limits, and endpoint throttles
- Public event catalog cache with version invalidation
- Prometheus `/metrics`, dependency gauges, and consistency alerts
- Backup/restore scripts, k6 load tests, and deployment notes

See [docs/production.md](docs/production.md) and [docs/load-test.md](docs/load-test.md). Admin and reporting remain in [docs/admin.md](docs/admin.md). Commerce remains in [docs/commerce.md](docs/commerce.md). Schema reference: [docs/schema.md](docs/schema.md).

## Stack

- NestJS 12 + TypeScript (ESM)
- PostgreSQL + Prisma 7
- Redis
- BullMQ
- Vitest
- k6
- Docker Compose
- Swagger / OpenAPI

## Prerequisites

- Node.js 20+
- npm
- Docker and Docker Compose **or** local PostgreSQL 16 and Redis
- k6 for load tests (`brew install k6`)
- `pg_dump` / `pg_restore` for backup checks

## Setup

```bash
cp .env.example .env
npm install
```

`npm install` runs `prisma generate`.

### Start PostgreSQL and Redis with Docker

```bash
npm run docker:up
```

Compose publishes:

- PostgreSQL: `localhost:5432` (`booking` / `booking`, database `booking`, timezone UTC)
- Redis: `localhost:6379`

If Docker is unavailable, run local PostgreSQL and Redis that match `DATABASE_URL` and `REDIS_URL` in `.env`.

### Apply migrations and seed

```bash
npx prisma migrate deploy
npx prisma db seed
```

For local schema changes during development:

```bash
npm run prisma:migrate
```

### Run the API

```bash
npm run start:dev
```

The process listens on `PORT` (default `3000`). Local Tavaro ports: booking-backend `3000`, tickets `3001`, landing `3002`, management `3003`, organizer `3012`, scanner `3013`, landing API `4000`.

| Endpoint | Purpose |
| --- | --- |
| `GET /health` | Liveness. Does not touch PostgreSQL or Redis. |
| `GET /ready` | Readiness. Fails with 503 if PostgreSQL or Redis is down. |
| `GET /metrics` | Prometheus metrics for HTTP, dependencies, queue, and consistency. |
| `GET /api/v1/status` | Versioned API status. |
| `POST /api/v1/auth/register` | Register a customer. Always returns a generic message. |
| `POST /api/v1/auth/verify-email` | Consume an email verification token. |
| `POST /api/v1/auth/login` | Issue access and refresh tokens. |
| `POST /api/v1/auth/refresh` | Rotate a refresh token. Reuse revokes the token family. |
| `POST /api/v1/auth/logout` | Revoke the current session. |
| `GET /api/v1/auth/me` | Current user. Requires a bearer token. |
| `GET /api/v1/access/*` | Role and organizer isolation probes. |
| `POST /api/v1/organizers` | Create an organizer profile (admins only). |
| `GET /api/v1/events` | Search published events. |
| `GET /api/v1/events/:idOrSlug` | Published event detail. |
| `POST /api/v1/organizers/:organizerId/events` | Create a draft event. |
| `GET /api/v1/events/:eventId/availability` | Ticket availability for a published event. |
| `POST /api/v1/bookings` | Reserve tickets for an event without dates (the store sells the rest). Requires `Idempotency-Key`. |
| `POST /api/v1/bookings/:bookingId/payments` | Create a payment order for a booking. |
| `POST /api/v1/payments/verify` | Verify a checkout signature and capture payment. |
| `POST /api/v1/payments/webhooks/razorpay` | Razorpay webhook receiver. |
| `GET /api/v1/tickets` | List the signed-in user's tickets. |
| `POST /api/v1/check-in/scan` | Gate scan and check-in. |
| `POST /api/v1/coupons/validate` | Validate a coupon before booking. |
| `POST /api/v1/organizers/:organizerId/coupons` | Create an organizer coupon. |
| `POST /api/v1/bookings/:bookingId/refunds` | Full or partial refund. |
| `GET /api/v1/bookings/:bookingId/refunds` | Refund history. |
| `POST /api/v1/organizers/:organizerId/settlements` | Create a settlement for a period. |
| `GET /api/v1/admin/jobs/failed` | Inspect failed notification jobs. |
| `POST /api/v1/admin/jobs/:jobId/retry` | Retry a failed notification job. |
| `GET /api/v1/admin/dashboard` | Cached platform dashboard. |
| `GET /api/v1/admin/users` | Paginated user management. |
| `GET /api/v1/admin/reports/commission` | Platform commission report. |
| `GET /api/v1/admin/analytics/revenue` | Revenue analytics. |
| `GET /api/v1/organizers/:organizerId/reports/sales` | Organizer sales report. |
| `GET /api/v1/organizers/:organizerId/reports/attendance` | Organizer attendance report. |
| `GET /docs` | Swagger UI |
| `GET /docs-json` | OpenAPI document |

Local seed accounts (`*@booking.local`) use `SEED_USER_PASSWORD`. Seed creates those logins and the organizer membership they need. It does not create events, tickets, or bookings. Verification and reset tokens stay in an in-process mail outbox for tests and are never written to logs. With `SMTP_URL` set, mail goes out over SMTP. Without it, development writes `.eml` files under `MAIL_DIRECTORY`. Payment success, payment failure, and ticket emails with QR codes are queued after the booking is confirmed or the payment fails.

## Scripts

```bash
npm run start:dev
npm run build
npm run start:prod
npm run lint
npm test
npm run test:e2e
npm run docker:up
npm run docker:down
npm run prisma:generate
npm run prisma:migrate
npm run prisma:deploy
npm run prisma:seed
npm run backup
npm run restore:check
npm run load:k6
```

### Regression tests

`npm run test:regression` runs every feature through the real API and a real Postgres. Redis and the job queue are kept in memory, so it needs only a throwaway database, migrated and seeded:

```bash
export DATABASE_URL=postgresql://booking:booking@localhost:5432/booking_test E2E_DATABASE_URL=postgresql://booking:booking@localhost:5432/booking_test
npx prisma migrate deploy && npm run prisma:seed
npm run test:regression
```

`npm run test:e2e` runs the same tests with a real Redis. `npm run test:backup` checks the backup scripts.

GitHub runs all of it on every push: `.github/workflows/test.yml`.

## Environments

`NODE_ENV` selects configuration:

| Environment | Behaviour |
| --- | --- |
| `development` | Local defaults for database, Redis, CORS, and JWT if variables are omitted. Swagger on. |
| `test` | Same local defaults. Used by Vitest. Catalog cache is skipped. |
| `production` | `DATABASE_URL`, `REDIS_URL`, `CORS_ORIGINS`, `JWT_ACCESS_SECRET`, Razorpay secrets, and `TICKET_TOKEN_SECRET` are required. Wildcard CORS is rejected. Swagger off unless `SWAGGER_ENABLED=true`. JSON logs. |

Config files are loaded in this order (first match wins for a given key, process env always wins):

1. `.env.${NODE_ENV}.local`
2. `.env.${NODE_ENV}`
3. `.env.local`
4. `.env`

## Environment variables

| Variable | Required | Description |
| --- | --- | --- |
| `NODE_ENV` | no | `development`, `test`, or `production`. Default `development`. |
| `HOST` | no | Bind address. Default `0.0.0.0`. |
| `PORT` | no | HTTP port. Default `3000`. |
| `LOG_LEVEL` | no | Nest log level. Default `log`. |
| `DATABASE_URL` | production | PostgreSQL URL. |
| `DATABASE_POOL_MAX` | no | PostgreSQL pool size. Default `10`. |
| `REDIS_URL` | production | Redis URL. |
| `CORS_ORIGINS` | production | Comma-separated browser origins. |
| `JWT_ACCESS_SECRET` | production | HS256 secret, at least 32 characters. |
| `JWT_ISSUER` | no | Access-token issuer. Default `booking-backend`. |
| `JWT_AUDIENCE` | no | Access-token audience. Default `booking-api`. |
| `JWT_ACCESS_TTL_SECONDS` | no | Access-token lifetime. Default `900`. |
| `JWT_REFRESH_TTL_SECONDS` | no | Refresh-session lifetime. Default `1209600`. |
| `BOOKING_HOLD_TTL_SECONDS` | no | How long reserved inventory is held. Default `600`. |
| `BOOKING_EXPIRY_INTERVAL_MS` | no | Expiry worker interval. Default `5000`. |
| `PAYMENTS_MODE` | production | `mock` or `razorpay`. Production defaults to `razorpay`. |
| `RAZORPAY_KEY_ID` | production | Razorpay key ID. |
| `RAZORPAY_KEY_SECRET` | production | Razorpay key secret. Used for checkout signatures. |
| `RAZORPAY_WEBHOOK_SECRET` | production | Secret used to verify webhook signatures. |
| `TICKET_TOKEN_SECRET` | production | Encrypts ticket QR tokens at rest. At least 32 characters. |
| `PLATFORM_COMMISSION_BPS` | no | Platform commission in basis points. Default `1000` (10%). |
| `EVENT_REMINDER_INTERVAL_MS` | no | Reminder worker interval. Default `60000`. |
| `DASHBOARD_CACHE_TTL_SECONDS` | no | Redis TTL for dashboard and sales summaries. Default `30`. |
| `EVENT_CACHE_TTL_SECONDS` | no | Redis TTL for public event list and detail. Default `15`. |
| `WORKERS_ENABLED` | no | `true` or `false`. Set `false` on extra API replicas. Default `true`. |
| `THROTTLE_LIMIT` | no | Default requests per minute. Default `120`. |
| `AUTH_THROTTLE_LIMIT` | no | Login/register/reset attempts per window. Default `5`. |
| `AUTH_THROTTLE_TTL_MS` | no | Auth rate-limit window. Default `60000`. |
| `BOOKING_THROTTLE_LIMIT` | no | Booking creates per minute. Default `20`. |
| `PAYMENT_VERIFY_THROTTLE_LIMIT` | no | Payment verify attempts per minute. Default `30`. |
| `CHECKIN_THROTTLE_LIMIT` | no | Ticket verify and check-in scans per minute. Default `60`. |
| `SEED_USER_PASSWORD` | no | Local seed password. Default `DevPassword123!`. |
| `SWAGGER_ENABLED` | no | `true` or `false`. |
| `OBSERVE_APP_KEY` | no | NestJS Observe key. |
| `OBSERVE_APP_SECRET` | no | NestJS Observe secret. |

Copy `.env.example` and fill in real values. Do not commit `.env`.

## Put it on Coolify

Deploy this API before the three booking websites. Use Nixpacks, not a static site.

1. Push this repo to GitHub.
2. In Coolify, create PostgreSQL 16 and Redis on the same server and network.
3. Create an application from the Git repo. Build pack: Nixpacks. Port: `3000`.
4. Set the variables in `deploy/.env.example`. Paste Coolify's internal `DATABASE_URL` and `REDIS_URL`.
5. Custom container name: `booking-backend`. The websites call `http://booking-backend:3000`.
6. Domain: `https://booking-api.tavaro.in`. Point the Razorpay webhook at `/api/v1/payments/webhooks/razorpay`.
7. Health checks: `/health` and `/ready`.

The start command applies migrations, seeds roles, and creates the first admin from `BOOTSTRAP_ADMIN_EMAIL` and `BOOTSTRAP_ADMIN_PASSWORD` when the database has no admin yet. Do not run the local seed in production.

Refresh tokens may be sent in the JSON body or in an `httpOnly` `refresh_token` cookie scoped to `/api/v1/auth`. The cookie is `Secure` in production and `SameSite=Lax`.

## Response format

Successful API responses:

```json
{
  "success": true,
  "data": {},
  "meta": {
    "requestId": "…",
    "timestamp": "2026-12-22T08:00:00.000Z"
  }
}
```

Errors:

```json
{
  "success": false,
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "Validation failed",
    "details": ["verbose must be a boolean value"]
  },
  "meta": {
    "requestId": "…",
    "timestamp": "2026-12-22T08:00:00.000Z"
  }
}
```

`/health`, `/ready`, and `/metrics` keep probe-friendly bodies and are excluded from the global `/api` prefix.

Send `X-Request-Id` to correlate a request. If omitted, the API generates one and returns it on the response.

## Observability

This project includes NestJS Observe. Until `OBSERVE_APP_KEY` is set, no telemetry is sent. Link a project with:

```bash
npx @nestjs/observe link
```

Production deployment, backup, and remaining risks are documented in [docs/production.md](docs/production.md).
