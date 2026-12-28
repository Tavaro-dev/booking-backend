-- The GST in each booking, for filing. Whether it was added to the price or already in it, the total is not enough to know.
ALTER TABLE "bookings"
  ADD COLUMN "gst_minor" INTEGER NOT NULL DEFAULT 0,
  -- The guest's own link, readable only with the server's secret, so an email can carry it.
  ADD COLUMN "token_ciphertext" TEXT,
  ADD COLUMN "refund_asked_at" TIMESTAMPTZ(6),
  ADD COLUMN "refund_note" TEXT,
  ADD COLUMN "refund_declined_at" TIMESTAMPTZ(6);

-- Bookings so far, where GST was added on top: what is left of the total once everything else is taken off.
UPDATE "bookings" b SET "gst_minor" = GREATEST(0, b."total_minor" - b."fee_minor"
  - COALESCE((SELECT SUM(i."total_minor") FROM "booking_items" i WHERE i."booking_id" = b."id"), 0)
  - COALESCE((SELECT SUM((x->>'price')::numeric * (x->>'count')::numeric) FROM jsonb_array_elements(CASE WHEN jsonb_typeof(b."extras") = 'array' THEN b."extras" ELSE '[]'::jsonb END) x), 0))::int
FROM "events" e
WHERE e."id" = b."event_id" AND b."token_hash" IS NOT NULL AND COALESCE(e."settings"->>'gstMode', 'add') <> 'include';

-- And where it was already in the price, at the event's rate.
UPDATE "bookings" b SET "gst_minor" = g."gst"
FROM (
  SELECT i."booking_id" AS "id", SUM(i."total_minor" - ROUND(i."total_minor" / (1 + (e."settings"->>'gstRate')::numeric / 100)))::int AS "gst"
  FROM "booking_items" i
  JOIN "bookings" x ON x."id" = i."booking_id"
  JOIN "events" e ON e."id" = x."event_id"
  JOIN "ticket_types" t ON t."id" = i."ticket_type_id"
  WHERE x."token_hash" IS NOT NULL AND e."settings"->>'gstMode' = 'include'
    AND jsonb_typeof(e."settings"->'gstRate') = 'number' AND (e."settings"->>'gstRate')::numeric > 0
    AND COALESCE(t."rules"->>'gst', 'true') <> 'false'
    AND NOT (COALESCE(e."settings"->>'gstExempt', 'false') = 'true' AND i."total_minor"::numeric / GREATEST(1, i."quantity" * i."admits") <= 50000)
  GROUP BY i."booking_id"
) g
WHERE g."id" = b."id";
