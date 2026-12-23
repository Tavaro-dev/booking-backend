# Load test report

Measured on 22 Dec 2026 against one local Node process (`node dist/main.js`) on port 3010, with Homebrew PostgreSQL 16 and Redis. This is not a cluster result and does not support a claim of one million users.

Rate limits were raised for the run (`THROTTLE_LIMIT`, `AUTH_THROTTLE_LIMIT`, `BOOKING_THROTTLE_LIMIT`, `PAYMENT_VERIFY_THROTTLE_LIMIT`, `CHECKIN_THROTTLE_LIMIT` = 100000) so k6 measured application work rather than the per-IP production throttles.

Command:

```bash
PORT=3010 THROTTLE_LIMIT=100000 AUTH_THROTTLE_LIMIT=100000 \
  BOOKING_THROTTLE_LIMIT=100000 PAYMENT_VERIFY_THROTTLE_LIMIT=100000 \
  CHECKIN_THROTTLE_LIMIT=100000 npm run start:prod

BASE_URL=http://127.0.0.1:3010 npm run load:k6
```

Script: `load/k6/booking.js`. Raw summary: `load/results/k6-20261222T094407Z.json`.

## Scenarios

| Scenario | VUs | Duration / iterations | What it hits |
| --- | --- | --- | --- |
| Browse | 10 | 20s | `GET /api/v1/events` and event detail |
| Search | 8 | 20s | `GET /api/v1/events?q=&city=&category=` |
| Login | 3 | 15s | `POST /api/v1/auth/login` |
| Booking | 4 | 20s | `POST /api/v1/bookings` on a 400-seat fixture |
| Payment webhook | 3 | 15s | booking + order + signed mock webhook |
| Ticket verify | 5 | 15s | `POST /api/v1/tickets/verify` |
| Inventory contention | 16 | 32 shared iterations | concurrent booking of an 8-seat fixture |

A first run without p99 used the same shape (`k6-20261222T094115Z.json`): 14,139 requests, 126.8 req/s, p50 5.37 ms, p95 16.33 ms, error rate 0%.

## Results (second run, with p99)

| Metric | Value |
| --- | --- |
| HTTP requests | 14,347 |
| Throughput | 128.8 req/s |
| Iterations | 12,454 (111.8 /s) |
| Max VUs | 24 |
| Error rate | 0.00% (0 / 14,347) |
| Checks | 6,384 / 6,384 passed |
| Latency avg | 6.83 ms |
| p50 | 5.25 ms |
| p95 | 15.01 ms |
| p99 | 37.11 ms |
| max | 446.19 ms |
| booking_created | 369 |
| booking_conflict | 24 |

k6 `http_req_failed` stayed 0% because 409 responses on sold-out inventory were marked expected.

## Runtime samples

From the first run, process 83459 (`node dist/main.js` on 3010):

| Time (UTC) | CPU | RSS | PostgreSQL connections (`booking`) | Redis clients |
| --- | --- | --- | --- | --- |
| 09:41:16 | 0.1% | 266 MB | 3 | 9 |
| 09:42:01 | 27.6% | 293 MB | 12 | 9 |
| 09:42:47 | 99.5% | 440 MB | 12 | 9 |
| 09:43:02 | 11.0% | 381 MB | 12 | 9 |

`DATABASE_POOL_MAX` is 10. Observed connections reached 12 because the sampler and other local sessions also connected. Redis `connected_clients` stayed at 9. Notification queue waiting/failed counts were 0 after the run.

The CPU spike lined up with payment webhook capture plus ticket issue. That path is the first saturation point on this laptop-sized process.

## Oversell check

After each run, the contention fixture had `total=8`, `reserved=8`, `sold=0`. 32 concurrent attempts produced 8 holds and 24 conflicts.

The booking/webhook fixture had `total=400` and `reserved + sold = 400` after both runs. PostgreSQL row locks prevented oversell.

The Phase 4 e2e test still covers 12 concurrent attempts against 3 seats: 3 successes, 9 conflicts.

## Query plans

Local catalog tables are tiny, so PostgreSQL chose sequential scans:

- Published event list: seq scan + sort, 0.056 ms execution
- Title/summary search: seq scan, 0.038 ms
- Inventory `FOR UPDATE` by `ticket_type_id`: seq scan on 3 rows, 0.047 ms. `ticket_type_id` is unique, so the planner should switch to the unique index as inventory rows grow.

No slow-query change was required at this data size. `listPublic` uses one `include` join, not per-row queries.

## Capacity limits

- One process on this machine sustained about 129 req/s with p99 under 40 ms for the mixed script above.
- Production login remains capped at `AUTH_THROTTLE_LIMIT` (default 5 / minute / IP).
- Booking create remains capped at 20 / minute / IP unless overridden.
- `GET /api/v1/events` is Redis-cached for `EVENT_CACHE_TTL_SECONDS` (default 15). Booking still reads PostgreSQL.
- Do not extrapolate these numbers to one million users. That would need a multi-instance cluster, a sized PostgreSQL primary, connection pooling in front of the database, and a separate load environment.

## Remaining issues found while measuring

- Local seed GA inventory still shows `sold_quantity=4` for four bookings already marked `REFUNDED`, with reservations still `CONFIRMED`. `/metrics` reports `booking_inconsistencies 1`. That data was left unchanged.
- Catalog cache can lag published inventory by up to the cache TTL. Availability has a separate cache. Writes stay in PostgreSQL.
- Prisma 7 CLI still carries high `npm audit` findings in `effect` and `mysql2`. The force fix downgrades Prisma and was not applied.
