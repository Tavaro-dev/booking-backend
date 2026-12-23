# Admin, analytics, and reporting

Phase 8 adds platform administration and organizer reporting. Financial figures are limited to platform admins and organizer owners.

## Admin APIs

All `/api/v1/admin/*` routes require `ADMIN` or `SUPER_ADMIN`.

- Dashboard summaries are aggregated in PostgreSQL and cached in Redis for `DASHBOARD_CACHE_TTL_SECONDS`. Tests skip the cache so assertions read current records.
- User, organizer, event, booking, refund, commission, and audit lists are paginated and accept `from` / `to` date filters.
- Booking and refund admin payloads include `userId` and amounts. They do not include customer email, phone, or ticket tokens.
- Sensitive actions write `audit_logs`: user status, organizer status, event unpublish/cancel, and admin refunds.

## Organizer reports

- `GET /api/v1/organizers/:organizerId/reports/sales` is limited to the organizer owner and platform admins.
- `GET /api/v1/organizers/:organizerId/reports/attendance` is available to organizer members except gate staff.
- An organizer cannot read another organizer's reports.

## Isolation after moderation

Suspending an organizer hides that organizer's published events from public catalog, availability, and booking create.
