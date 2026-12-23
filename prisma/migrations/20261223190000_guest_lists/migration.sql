-- People who come without a ticket: press, artists, sponsors, friends.
-- They take no capacity and may come on any date of the event.

CREATE TABLE "guest_lists" (
  "id" UUID NOT NULL,
  "event_id" UUID NOT NULL,
  "name" TEXT NOT NULL,
  "most" INTEGER,
  "position" INTEGER GENERATED ALWAYS AS IDENTITY,
  CONSTRAINT "guest_lists_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "guest_lists_most_check" CHECK ("most" IS NULL OR "most" > 0)
);

CREATE UNIQUE INDEX "guest_lists_name" ON "guest_lists" ("event_id", lower("name"));
CREATE INDEX "guest_lists_event_id_position_idx" ON "guest_lists" ("event_id", "position");

ALTER TABLE "guest_lists"
  ADD CONSTRAINT "guest_lists_event_id_fkey"
  FOREIGN KEY ("event_id") REFERENCES "events"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "list_guests" (
  "id" UUID NOT NULL,
  "list_id" UUID NOT NULL,
  "name" TEXT NOT NULL,
  "email" TEXT NOT NULL DEFAULT '',
  "plus" INTEGER NOT NULL DEFAULT 0,
  "position" INTEGER GENERATED ALWAYS AS IDENTITY,
  CONSTRAINT "list_guests_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "list_guests_plus_check" CHECK ("plus" BETWEEN 0 AND 20)
);

CREATE UNIQUE INDEX "list_guests_who" ON "list_guests" ("list_id", lower("name"), lower("email"));
CREATE INDEX "list_guests_list_id_position_idx" ON "list_guests" ("list_id", "position");

ALTER TABLE "list_guests"
  ADD CONSTRAINT "list_guests_list_id_fkey"
  FOREIGN KEY ("list_id") REFERENCES "guest_lists"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "list_entries" (
  "guest_id" UUID NOT NULL,
  "slot_id" UUID NOT NULL,
  "place" INTEGER NOT NULL,
  "at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "staff_user_id" UUID NOT NULL,
  CONSTRAINT "list_entries_pkey" PRIMARY KEY ("guest_id", "slot_id", "place"),
  CONSTRAINT "list_entries_place_check" CHECK ("place" > 0)
);

CREATE INDEX "list_entries_slot_id_idx" ON "list_entries" ("slot_id");

ALTER TABLE "list_entries"
  ADD CONSTRAINT "list_entries_guest_id_fkey"
  FOREIGN KEY ("guest_id") REFERENCES "list_guests"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "list_entries"
  ADD CONSTRAINT "list_entries_slot_id_fkey"
  FOREIGN KEY ("slot_id") REFERENCES "event_slots"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "list_entries"
  ADD CONSTRAINT "list_entries_staff_user_id_fkey"
  FOREIGN KEY ("staff_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
