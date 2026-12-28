-- What the team sets once for every event. It used to live in each person's browser.
CREATE TABLE "organizer_settings" (
    "organizer_id" UUID NOT NULL,
    "data" JSONB NOT NULL DEFAULT '{}',
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    CONSTRAINT "organizer_settings_pkey" PRIMARY KEY ("organizer_id")
);

-- Events still being written, so anyone in the team can carry on with one.
CREATE TABLE "event_drafts" (
    "id" UUID NOT NULL,
    "organizer_id" UUID NOT NULL,
    "site" TEXT,
    "data" JSONB NOT NULL,
    "cover" TEXT NOT NULL DEFAULT '',
    "version" INTEGER NOT NULL DEFAULT 1,
    "updated_by_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    CONSTRAINT "event_drafts_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "waitlist_entries" (
    "id" UUID NOT NULL,
    "event_id" UUID NOT NULL,
    "slot_id" UUID NOT NULL,
    "ticket_type_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "phone" TEXT NOT NULL DEFAULT '',
    "quantity" INTEGER NOT NULL,
    "offered_at" TIMESTAMPTZ(6),
    "booking_id" UUID,
    "removed_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "waitlist_entries_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "event_drafts_organizer_id_updated_at_idx" ON "event_drafts"("organizer_id", "updated_at");
CREATE INDEX "event_drafts_organizer_id_site_idx" ON "event_drafts"("organizer_id", "site");
CREATE UNIQUE INDEX "waitlist_entries_booking_id_key" ON "waitlist_entries"("booking_id");
CREATE INDEX "waitlist_entries_slot_id_created_at_idx" ON "waitlist_entries"("slot_id", "created_at");
CREATE INDEX "waitlist_entries_event_id_created_at_idx" ON "waitlist_entries"("event_id", "created_at");

ALTER TABLE "organizer_settings" ADD CONSTRAINT "organizer_settings_organizer_id_fkey" FOREIGN KEY ("organizer_id") REFERENCES "organizers"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "event_drafts" ADD CONSTRAINT "event_drafts_organizer_id_fkey" FOREIGN KEY ("organizer_id") REFERENCES "organizers"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "event_drafts" ADD CONSTRAINT "event_drafts_updated_by_id_fkey" FOREIGN KEY ("updated_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "waitlist_entries" ADD CONSTRAINT "waitlist_entries_event_id_fkey" FOREIGN KEY ("event_id") REFERENCES "events"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "waitlist_entries" ADD CONSTRAINT "waitlist_entries_slot_id_fkey" FOREIGN KEY ("slot_id") REFERENCES "event_slots"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "waitlist_entries" ADD CONSTRAINT "waitlist_entries_ticket_type_id_fkey" FOREIGN KEY ("ticket_type_id") REFERENCES "ticket_types"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "waitlist_entries" ADD CONSTRAINT "waitlist_entries_booking_id_fkey" FOREIGN KEY ("booking_id") REFERENCES "bookings"("id") ON DELETE SET NULL ON UPDATE CASCADE;
