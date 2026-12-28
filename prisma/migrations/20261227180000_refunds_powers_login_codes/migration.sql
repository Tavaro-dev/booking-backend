-- A payout can now take back money refunded after an earlier payout: a second line for the same booking, marked as such.
ALTER TABLE "settlement_lines" ADD COLUMN "adjustment" BOOLEAN NOT NULL DEFAULT false;
DROP INDEX "settlement_lines_booking_id_key";
CREATE INDEX "settlement_lines_booking_id_idx" ON "settlement_lines"("booking_id");
-- Still at most one payout for each booking.
CREATE UNIQUE INDEX "settlement_lines_paid_once" ON "settlement_lines"("booking_id") WHERE NOT "adjustment";

-- What an admin has switched off for one team member. Empty: everything their role may do, as before.
ALTER TABLE "organizer_members" ADD COLUMN "blocked_powers" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];

-- The code emailed at sign-in, when that is switched on.
ALTER TYPE "AuthTokenType" ADD VALUE 'LOGIN_CODE';
ALTER TABLE "auth_tokens" ADD COLUMN "code_hash" TEXT;
ALTER TABLE "auth_tokens" ADD COLUMN "tries" INTEGER NOT NULL DEFAULT 0;
