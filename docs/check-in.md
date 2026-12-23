# Tickets and check-in

Tickets are issued only after a booking is `CONFIRMED`. Each purchased seat becomes one ticket with an opaque QR token.

## Token handling

- The QR payload is a random token. It does not contain a name, email, booking ID, or other personal data.
- PostgreSQL stores `token_hash` (SHA-256) for lookup and `token_ciphertext` so the ticket owner can download the QR later.
- Scan and verify endpoints hash the presented token and look up the ticket. QR contents alone are never trusted.

## Customer APIs

- `GET /api/v1/tickets`
- `GET /api/v1/tickets/:ticketId`
- `GET /api/v1/tickets/:ticketId/download`

## Gate APIs

- `POST /api/v1/tickets/verify` checks validity without checking in.
- `POST /api/v1/check-in/scan` checks in a ticket for one event.
- `GET /api/v1/events/:eventId/check-ins` returns scan history.

Check-in locks the ticket row, accepts only `VALID` tickets for the scanned event, and relies on a partial unique index so two simultaneous scans cannot both succeed. Every scan that resolves a ticket writes a `check_ins` row and an audit log.

Gate staff can scan only events that belong to an organizer they actively belong to. Admins can scan any event.

Cancelled, refunded, and already used tickets are rejected. A refund marks tickets `REFUNDED`.

## Offline policy

Offline scanning is not supported. Validity, refunds, and duplicate prevention are decided by PostgreSQL at scan time. A gate device must be online; cached “valid” results must not admit a guest.
