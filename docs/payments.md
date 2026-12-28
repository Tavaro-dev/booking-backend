# Payments and webhooks

Phase 5 charges bookings through Razorpay. The API never trusts a frontend success flag. A booking is confirmed only after the server verifies a checkout signature or a webhook signature and then reconciles the payment with the stored order.

## Modes

| `PAYMENTS_MODE` | Behaviour |
| --- | --- |
| `mock` | Default outside production. Creates local `order_mock_…` IDs and accepts `pay_ok_<orderId>` / `pay_fail_<orderId>` without calling Razorpay. |
| `razorpay` | Calls `https://api.razorpay.com/v1`. Required in production. |

Secrets stay in environment variables:

- `RAZORPAY_KEY_ID`
- `RAZORPAY_KEY_SECRET`
- `RAZORPAY_WEBHOOK_SECRET`

Do not store card numbers, CVVs, or other payment credentials.

## Checkout flow

1. `POST /api/v1/bookings/:bookingId/payments` creates a Razorpay order for the booking total in minor units.
2. The client opens Razorpay Checkout with `providerOrderId`, `amountMinor`, `currency`, and `keyId`.
3. `POST /api/v1/payments/verify` checks `HMAC_SHA256(order_id + "|" + payment_id, key_secret)` against `razorpay_signature`, using the order ID stored on the server.
4. The server fetches the payment from the provider and confirms the booking only when amount, currency, and capture status match.

A frontend redirect to a success page does not confirm a booking.

## Webhooks

Configure Razorpay to send events to:

```text
POST /api/v1/payments/webhooks/razorpay
```

The handler verifies `X-Razorpay-Signature` with HMAC-SHA256 over the **raw** request body and `RAZORPAY_WEBHOOK_SECRET`. Parsed JSON is not used for signature checks.

`X-Razorpay-Event-Id` is stored uniquely so duplicate deliveries are acknowledged without applying the payment twice. Out-of-order `payment.failed` events are ignored after a capture.

Handled events:

- `payment.authorized`
- `payment.captured`
- `payment.failed`
- `refund.created`
- `refund.processed`
- `refund.failed`

If a capture arrives after the hold expired or the booking was cancelled, the booking stays unpaid and the payment is refunded.

## Sandbox testing

1. Create a Razorpay test account and copy the test key ID and secret.
2. Set `PAYMENTS_MODE=razorpay` and the test keys in `.env`.
3. Create a booking, then create a payment order.
4. Complete checkout with Razorpay test cards from the Razorpay dashboard.
5. For local webhooks, expose the API with a tunnel and register `https://<tunnel>/api/v1/payments/webhooks/razorpay`. Use the same webhook secret configured in Razorpay.
6. Replay the same event from the Razorpay dashboard and confirm the booking is not charged twice.

Local automated tests run in `PAYMENTS_MODE=mock` and sign payloads with the mock secrets from `.env.example`.

## Refunds

`POST /api/v1/bookings/:bookingId/refunds` starts a full refund of a confirmed booking. Refund status is stored on `refunds` and updated by provider responses and webhooks. A completed refund marks issued tickets `REFUNDED`.
