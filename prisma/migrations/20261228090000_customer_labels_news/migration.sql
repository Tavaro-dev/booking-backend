-- What the team calls a customer, such as VIP.
ALTER TABLE "customer_notes" ADD COLUMN "labels" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];

-- Whether the guest ticked "send me news and offers". NULL: they were never asked, as before today or when the team booked for them.
ALTER TABLE "bookings" ADD COLUMN "wants_news" BOOLEAN;
