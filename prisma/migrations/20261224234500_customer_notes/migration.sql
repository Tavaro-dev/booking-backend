-- What an organizer's team writes about a customer. Customers are bookings with the same email, so the note is kept under that.

CREATE TABLE "customer_notes" (
    "organizer_id" UUID NOT NULL,
    "customer" TEXT NOT NULL,
    "note" TEXT NOT NULL,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "customer_notes_pkey" PRIMARY KEY ("organizer_id", "customer")
);

ALTER TABLE "customer_notes"
  ADD CONSTRAINT "customer_notes_organizer_id_fkey"
  FOREIGN KEY ("organizer_id") REFERENCES "organizers"("id") ON DELETE CASCADE ON UPDATE CASCADE;
