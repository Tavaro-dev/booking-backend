-- Integrity constraints that Prisma schema cannot express directly.

ALTER TABLE "ticket_types"
  ADD CONSTRAINT "ticket_types_price_non_negative" CHECK ("price_minor" >= 0),
  ADD CONSTRAINT "ticket_types_order_limits" CHECK ("min_per_order" >= 1 AND "max_per_order" >= "min_per_order");

ALTER TABLE "ticket_inventories"
  ADD CONSTRAINT "ticket_inventories_non_negative" CHECK (
    "total_quantity" >= 0 AND "reserved_quantity" >= 0 AND "sold_quantity" >= 0
  ),
  ADD CONSTRAINT "ticket_inventories_capacity" CHECK (
    "reserved_quantity" + "sold_quantity" <= "total_quantity"
  );

ALTER TABLE "inventory_reservations"
  ADD CONSTRAINT "inventory_reservations_quantity_positive" CHECK ("quantity" > 0);

ALTER TABLE "bookings"
  ADD CONSTRAINT "bookings_amounts_non_negative" CHECK (
    "subtotal_minor" >= 0 AND "discount_minor" >= 0 AND "total_minor" >= 0
  );

ALTER TABLE "booking_items"
  ADD CONSTRAINT "booking_items_quantity_positive" CHECK ("quantity" > 0),
  ADD CONSTRAINT "booking_items_amounts_non_negative" CHECK (
    "unit_price_minor" >= 0 AND "total_minor" >= 0
  );

ALTER TABLE "payments"
  ADD CONSTRAINT "payments_amount_non_negative" CHECK ("amount_minor" >= 0);

ALTER TABLE "refunds"
  ADD CONSTRAINT "refunds_amount_positive" CHECK ("amount_minor" > 0);

ALTER TABLE "coupons"
  ADD CONSTRAINT "coupons_discount_value_positive" CHECK ("discount_value" > 0),
  ADD CONSTRAINT "coupons_limits_non_negative" CHECK (
    "min_order_minor" >= 0 AND "used_count" >= 0 AND "per_user_limit" >= 1
  );

ALTER TABLE "events"
  ADD CONSTRAINT "events_schedule_valid" CHECK (
    "ends_at" > "starts_at" AND "sales_end_at" >= "sales_start_at"
  );

-- At most one successful check-in per ticket. Failed scans remain auditable.
CREATE UNIQUE INDEX "check_ins_ticket_success_uidx"
  ON "check_ins" ("ticket_id")
  WHERE "result" = 'SUCCESS';
