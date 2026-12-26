-- One ticket per number in a booking, so a payment handled twice can never make a second set.
-- Fails while a booking still holds doubled tickets: remove those first.
CREATE UNIQUE INDEX "tickets_booking_id_position_key" ON "tickets"("booking_id", "position");
