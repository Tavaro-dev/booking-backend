-- How a guest paid when the team collected the money: cash, upi, bank or cheque. Empty for online payments and older rows.
ALTER TABLE "payments" ADD COLUMN "paid_by" TEXT;
