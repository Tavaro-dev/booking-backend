-- Paid guest lists: phone bookings with a custom price, a hold, and a pay link.
-- Free lists stay as they are.

ALTER TYPE "PaymentProvider" ADD VALUE 'OFFLINE';

ALTER TABLE "guest_lists"
  ADD COLUMN "kind" TEXT NOT NULL DEFAULT 'free',
  ADD COLUMN "booking_id" UUID,
  ADD COLUMN "contact_name" TEXT NOT NULL DEFAULT '',
  ADD COLUMN "contact_phone" TEXT NOT NULL DEFAULT '',
  ADD COLUMN "contact_email" TEXT NOT NULL DEFAULT '',
  ADD COLUMN "slot_id" UUID,
  ADD COLUMN "ticket_type_id" UUID,
  ADD COLUMN "quantity" INTEGER,
  ADD COLUMN "unit_price_minor" INTEGER,
  ADD COLUMN "pay_hours" INTEGER,
  ADD COLUMN "pay_token" TEXT,
  ADD CONSTRAINT "guest_lists_kind_check" CHECK ("kind" IN ('free', 'paid')),
  ADD CONSTRAINT "guest_lists_quantity_check" CHECK ("quantity" IS NULL OR "quantity" > 0),
  ADD CONSTRAINT "guest_lists_unit_price_check" CHECK ("unit_price_minor" IS NULL OR "unit_price_minor" >= 0),
  ADD CONSTRAINT "guest_lists_pay_hours_check" CHECK ("pay_hours" IS NULL OR "pay_hours" > 0);

CREATE UNIQUE INDEX "guest_lists_booking_id_key" ON "guest_lists" ("booking_id");

ALTER TABLE "guest_lists"
  ADD CONSTRAINT "guest_lists_booking_id_fkey"
  FOREIGN KEY ("booking_id") REFERENCES "bookings"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "guest_lists"
  ADD CONSTRAINT "guest_lists_slot_id_fkey"
  FOREIGN KEY ("slot_id") REFERENCES "event_slots"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "guest_lists"
  ADD CONSTRAINT "guest_lists_ticket_type_id_fkey"
  FOREIGN KEY ("ticket_type_id") REFERENCES "ticket_types"("id") ON DELETE SET NULL ON UPDATE CASCADE;
