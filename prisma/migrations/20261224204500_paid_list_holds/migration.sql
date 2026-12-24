-- Paid lists are named first. Each added person is a ticket hold on that list.

CREATE TABLE "guest_list_holds" (
    "id" UUID NOT NULL,
    "list_id" UUID NOT NULL,
    "booking_id" UUID,
    "contact_name" TEXT NOT NULL DEFAULT '',
    "contact_phone" TEXT NOT NULL DEFAULT '',
    "contact_email" TEXT NOT NULL DEFAULT '',
    "slot_id" UUID,
    "ticket_type_id" UUID,
    "quantity" INTEGER NOT NULL,
    "unit_price_minor" INTEGER NOT NULL,
    "pay_hours" INTEGER NOT NULL,
    "pay_token" TEXT,
    "position" SERIAL NOT NULL,

    CONSTRAINT "guest_list_holds_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "guest_list_holds_quantity_check" CHECK ("quantity" > 0),
    CONSTRAINT "guest_list_holds_unit_price_check" CHECK ("unit_price_minor" >= 0),
    CONSTRAINT "guest_list_holds_pay_hours_check" CHECK ("pay_hours" > 0)
);

CREATE UNIQUE INDEX "guest_list_holds_booking_id_key" ON "guest_list_holds"("booking_id");

CREATE INDEX "guest_list_holds_list_id_position_idx" ON "guest_list_holds"("list_id", "position");

ALTER TABLE "guest_list_holds"
  ADD CONSTRAINT "guest_list_holds_list_id_fkey"
  FOREIGN KEY ("list_id") REFERENCES "guest_lists"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "guest_list_holds"
  ADD CONSTRAINT "guest_list_holds_booking_id_fkey"
  FOREIGN KEY ("booking_id") REFERENCES "bookings"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "guest_list_holds"
  ADD CONSTRAINT "guest_list_holds_slot_id_fkey"
  FOREIGN KEY ("slot_id") REFERENCES "event_slots"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "guest_list_holds"
  ADD CONSTRAINT "guest_list_holds_ticket_type_id_fkey"
  FOREIGN KEY ("ticket_type_id") REFERENCES "ticket_types"("id") ON DELETE SET NULL ON UPDATE CASCADE;
