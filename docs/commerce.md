# Coupons, refunds, settlements, and notifications

Phase 7 adds commercial controls around a confirmed booking: discounts, money-back flows, organizer payouts, and email jobs.

## Coupons

`POST /api/v1/coupons/validate` prices an order and checks a code without consuming it. Booking create accepts optional `couponCode`.

Rules:

- Fixed discounts are minor units. Percentage discounts are whole percents, optionally capped by `maxDiscountMinor`.
- Codes have `startsAt` / `expiresAt`, `minOrderMinor`, `usageLimit`, and `perUserLimit`.
- A coupon may be limited to one event or one organizer.
- Redemption happens inside the booking transaction. The coupon row is locked with `SELECT … FOR UPDATE`, then `used_count` is incremented only when it is still below `usage_limit`.
- Cancel and expiry release the redemption so unused holds do not consume limits. Paid bookings keep the redemption.

## Refunds

`POST /api/v1/bookings/:bookingId/refunds` refunds a confirmed booking. Omit `amountMinor` for the remaining captured amount. `GET /api/v1/bookings/:bookingId/refunds` returns history.

Eligibility:

- Booking is `CONFIRMED` or `REFUND_DUE` (or already `REFUNDED`, which returns the existing refund).
- No ticket on the booking is `CHECKED_IN`.
- Amount cannot exceed captured minus pending/processing/processed refunds.

A partial refund sets the payment to `PARTIALLY_REFUNDED` and leaves tickets and inventory in place. A refund that covers the remaining captured amount marks the booking `REFUNDED`, releases sold inventory, and invalidates tickets. Each processed refund writes a `reconciliation_records` row.

## Settlements

`POST /api/v1/organizers/:organizerId/settlements` collects confirmed and refunded bookings in a period that are not already on a settlement line.

For each booking:

- Gross is the captured payment amount.
- Refunds are processed refund totals.
- Commission is `PLATFORM_COMMISSION_BPS` of net sales (`gross - refunds`), floored.
- Organizer net is net sales minus commission.

A booking is paid out once. Refunds sent after its payout are taken off the next settlement, as a line with `adjustment`, and their commission is given back. Capture and refund amounts are stored as reconciliation records. `POST .../settlements/:settlementId/pay` marks a settlement paid. Only admins can.

## Notifications

Booking confirmation, payment capture or failure, ticket delivery, refund updates, and event reminders are written to `notifications` with a unique `dedupe_key` and queued on BullMQ. Guest bookings store a null `user_id` and send to `buyer_email`.

The worker sends mail over SMTP when `SMTP_URL` is set. A captured payment sends a payment-success message. A failed payment sends the failure reason. Ticket delivery sends each ticket name, code, and QR as an inline PNG. Jobs retry with exponential backoff. The worker marks a notification `SENT` only once, so a retry cannot send a second booking confirmation. Failed jobs stay in Redis. Admins can inspect them at `GET /api/v1/admin/jobs/failed` and retry with `POST /api/v1/admin/jobs/:jobId/retry`.

The reminder worker is disabled when `NODE_ENV=test`.
