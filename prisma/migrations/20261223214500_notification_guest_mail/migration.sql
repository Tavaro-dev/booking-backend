-- Guest bookings have no user account. Ticket and payment mail still needs a notification row.
ALTER TABLE "notifications" ALTER COLUMN "user_id" DROP NOT NULL;
