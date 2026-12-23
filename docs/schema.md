# Database schema

PostgreSQL schema for the booking backend. Prisma models live in `prisma/schema.prisma`. SQL migrations live in `prisma/migrations`.

## Conventions

- Primary keys are UUID v7 (`uuid(7)`), stored as `uuid`.
- Timestamps use `timestamptz` and are written in UTC.
- Money is stored as integer **minor units** (`*_minor`). For INR, `149900` means ₹1,499.00.
- Coupon percentage values are whole percents (`10` = 10%). Fixed coupon values are minor units.
- Image files are not stored in PostgreSQL. Events keep a `cover_image_url` for object storage.
- `created_at` / `updated_at` exist on mutable tables. Append-only tables (`check_ins`, `audit_logs`, `coupon_redemptions`, join tables) keep `created_at`.

## Entity map

| Area | Tables |
| --- | --- |
| Identity | `users`, `roles`, `permissions`, `user_roles`, `role_permissions`, `auth_sessions`, `auth_tokens` |
| Organizers | `organizers`, `organizer_members`, `organizer_member_permissions` |
| Catalog | `venues`, `event_categories`, `events`, `ticket_types` |
| Inventory | `ticket_inventories`, `inventory_reservations` |
| Commerce | `bookings`, `booking_items`, `payments`, `refunds`, `payment_webhook_events`, `coupons`, `coupon_redemptions`, `settlements`, `settlement_lines`, `reconciliation_records` |
| Fulfilment | `tickets`, `check_ins` |
| Platform | `notifications`, `audit_logs` |

## Relationships

- A user can hold many system roles (`CUSTOMER`, `ORGANIZER`, `ORGANIZER_STAFF`, `GATE_STAFF`, `ADMIN`, `SUPER_ADMIN`).
- Refresh sessions live in `auth_sessions`. Only a SHA-256 hash of the refresh token is stored. Rotation keeps the previous hash so reuse can revoke the whole token family.
- Email verification and password-reset secrets live in `auth_tokens` as hashes with expiry and consumption timestamps.
- An organizer has one owner user and many members. Members can receive organizer-specific permissions.
- An event belongs to one organizer, venue, and category, and has many ticket types.
- Each ticket type has one inventory row: `reserved + sold <= total`, and none of those quantities can be negative.
- Booking creates lock inventory rows with `SELECT … FOR UPDATE`, then increment `reserved_quantity`. Cancel and expiry decrement the hold. Confirmation moves quantity from reserved to sold.
- A booking belongs to one customer and one event, has many items, optional coupon, payments, refunds, and tickets.
- Booking `idempotency_key` is unique so retried creates cannot insert a second booking.
- Payment provider order IDs and payment IDs are unique when present.
- Razorpay webhook deliveries are stored in `payment_webhook_events` with a unique provider event ID so retries cannot confirm a booking twice.
- Ticket QR secrets are stored as `token_hash`. Owners retrieve the QR through `token_ciphertext`. Raw tokens and personal data are not stored in plaintext.
- A ticket can have many check-in attempts. A partial unique index allows only one `SUCCESS` row per ticket.
- Coupon redemptions lock the coupon row and increment `used_count` only while the usage limit still allows it. Cancel and expiry delete the redemption and decrement `used_count`.
- A settlement belongs to one organizer and has unique per-booking lines. Reconciliation records attach captures and refunds to a settlement or payment.
- Notifications store a unique `dedupe_key` so the same booking confirmation cannot be queued twice. Guest mail uses a null `user_id` and the buyer email in the payload.

## Indexes

Indexes follow lookup patterns rather than covering every column:

- Users by `status`; roles/permissions by unique name/code
- Events by organizer+status, published listing (`status`, `starts_at`), category, venue, unique slug
- Bookings by customer history, event+status, expiry worker (`status`, `expires_at`), and admin date filters (`created_at`, `status`+`created_at`)
- Payments by capture time (`status`, `paid_at`)
- Refunds by status and created time
- Reservations by expiry (`status`, `expires_at`) and inventory+status
- Tickets by owner history, event+status, unique token hash
- Check-ins by event timeline and ticket history
- Notifications by user and by pending status
- Audit logs by resource, actor, and time

## Seed data

`npx prisma db seed` upserts development records:

- Six role accounts (`*@booking.local`)
- Organizer `navedhana-live` with owner, staff, and gate members

Seed does not create venues, events, tickets, coupons, or bookings. Seed accounts use Argon2id hashes of `SEED_USER_PASSWORD` (default `DevPassword123!` for local development only). Organizer members also receive default organizer-specific permissions (`organizer.manage`, `events.manage`, or `tickets.scan`).

## Commands

```bash
npx prisma generate
npx prisma migrate deploy
npx prisma db seed
```

Apply migrations as a release step. Do not run `migrate dev` against production.
