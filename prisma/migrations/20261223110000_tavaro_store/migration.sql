-- Tavaro guest checkout, slots, photos, admits, and staff lockout.

ALTER TYPE "BookingStatus" ADD VALUE IF NOT EXISTS 'REFUND_DUE';
ALTER TYPE "CheckInResult" ADD VALUE IF NOT EXISTS 'WRONG_DATE';
ALTER TYPE "CheckInResult" ADD VALUE IF NOT EXISTS 'CANCELLED';

ALTER TABLE "users"
  ADD COLUMN IF NOT EXISTS "failed_logins" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "locked_until" TIMESTAMPTZ(6);

CREATE TABLE IF NOT EXISTS "event_images" (
  "id" UUID NOT NULL,
  "type" TEXT NOT NULL,
  "bytes" BYTEA NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "event_images_pkey" PRIMARY KEY ("id")
);

ALTER TABLE "events"
  ADD COLUMN IF NOT EXISTS "about" TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS "duration" TEXT,
  ADD COLUMN IF NOT EXISTS "image_alt" TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS "image_id" UUID;

ALTER TABLE "events"
  ADD CONSTRAINT "events_image_id_fkey"
  FOREIGN KEY ("image_id") REFERENCES "event_images"("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE TABLE IF NOT EXISTS "event_slots" (
  "id" UUID NOT NULL,
  "event_id" UUID NOT NULL,
  "starts_at" TIMESTAMPTZ(6) NOT NULL,
  "capacity" INTEGER NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL,
  CONSTRAINT "event_slots_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "event_slots_capacity_non_negative" CHECK ("capacity" >= 0)
);

CREATE UNIQUE INDEX IF NOT EXISTS "event_slots_event_id_starts_at_key" ON "event_slots"("event_id", "starts_at");
CREATE INDEX IF NOT EXISTS "event_slots_event_id_starts_at_idx" ON "event_slots"("event_id", "starts_at");

ALTER TABLE "event_slots"
  ADD CONSTRAINT "event_slots_event_id_fkey"
  FOREIGN KEY ("event_id") REFERENCES "events"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "ticket_types"
  ADD COLUMN IF NOT EXISTS "admits" INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS "quantity" INTEGER;

ALTER TABLE "ticket_types"
  ADD CONSTRAINT "ticket_types_admits_range" CHECK ("admits" >= 1 AND "admits" <= 20);

ALTER TABLE "bookings"
  ALTER COLUMN "user_id" DROP NOT NULL,
  ADD COLUMN IF NOT EXISTS "slot_id" UUID,
  ADD COLUMN IF NOT EXISTS "code" TEXT,
  ADD COLUMN IF NOT EXISTS "token_hash" TEXT,
  ADD COLUMN IF NOT EXISTS "buyer_name" TEXT,
  ADD COLUMN IF NOT EXISTS "buyer_email" TEXT,
  ADD COLUMN IF NOT EXISTS "buyer_phone" TEXT,
  ADD COLUMN IF NOT EXISTS "buyer_address" TEXT,
  ADD COLUMN IF NOT EXISTS "buyer_city" TEXT,
  ADD COLUMN IF NOT EXISTS "buyer_state" TEXT,
  ADD COLUMN IF NOT EXISTS "buyer_postal" TEXT,
  ADD COLUMN IF NOT EXISTS "hold_ip" TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS "bookings_code_key" ON "bookings"("code");
CREATE UNIQUE INDEX IF NOT EXISTS "bookings_token_hash_key" ON "bookings"("token_hash");
CREATE INDEX IF NOT EXISTS "bookings_slot_id_status_idx" ON "bookings"("slot_id", "status");
CREATE INDEX IF NOT EXISTS "bookings_hold_ip_status_idx" ON "bookings"("hold_ip", "status");

ALTER TABLE "bookings"
  ADD CONSTRAINT "bookings_slot_id_fkey"
  FOREIGN KEY ("slot_id") REFERENCES "event_slots"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "booking_items"
  ADD COLUMN IF NOT EXISTS "admits" INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS "name" TEXT NOT NULL DEFAULT '';

ALTER TABLE "inventory_reservations"
  ALTER COLUMN "user_id" DROP NOT NULL;

ALTER TABLE "tickets"
  ALTER COLUMN "user_id" DROP NOT NULL,
  ADD COLUMN IF NOT EXISTS "position" INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS "checked_in_by" UUID;

-- One slot per existing event so catalog rows remain bookable after the cutover.
INSERT INTO "event_slots" ("id", "event_id", "starts_at", "capacity", "created_at", "updated_at")
SELECT gen_random_uuid(), e."id", e."starts_at",
  GREATEST(COALESCE((
    SELECT SUM(i."total_quantity") FROM "ticket_types" t
    JOIN "ticket_inventories" i ON i."ticket_type_id" = t."id"
    WHERE t."event_id" = e."id"
  ), 100), 1),
  CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM "events" e
WHERE NOT EXISTS (SELECT 1 FROM "event_slots" s WHERE s."event_id" = e."id");
