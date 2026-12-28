import { BadRequestException } from '@nestjs/common';

/** A phone number with 7 to 15 digits, as the booking pages ask for it. */
export const PHONE = /^(?!\D*(\d)(?:\D*\1)*\D*$)\+?(?:[\s().-]*\d){7,15}[\s().-]*$/; // and not one digit over and over

/** The highest price the forms take, ₹99,99,999.99, and the most one booking can come to (what the database can hold). */
const MOST_PRICE = 999_999_999;
const MOST_TOTAL = 2_147_483_647;

export function assertPrice(price: number) {
  if (price !== 0 && price < 100) throw new BadRequestException('The price must be at least ₹1, or free');
  if (price > MOST_PRICE) throw new BadRequestException('The price can be at most ₹99,99,999.99.');
}

/** `lines` before any discount, because each is stored too. */
export function assertTotal(total: number, lines: { price: number; count: number }[]) {
  if (Math.max(total, lines.reduce((n, line) => n + line.price * line.count, 0)) > MOST_TOTAL) {
    throw new BadRequestException('This comes to more than one payment can take. Please book fewer tickets at a time.');
  }
}

/** A day that is on the calendar, not 31 February. */
export const isDay = (value: string) =>
  /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(value)) && new Date(value).toISOString().startsWith(value);

const CHARS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
/** State code, PAN, a number, Z, then a check character. The organizer app has the same check (lib/tax.ts). */
export function okGstin(value: string) {
  const g = value.replace(/\s/g, '').toUpperCase();
  if (!/^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(g)) return false;
  const sum = [...g].slice(0, 14).reduce((n, c, i) => {
    const x = CHARS.indexOf(c) * (i % 2 ? 2 : 1);
    return n + Math.floor(x / 36) + (x % 36);
  }, 0);
  return CHARS[(36 - (sum % 36)) % 36] === g[14];
}

export function assertGst(gstin: string, rate: number) {
  if (gstin && !okGstin(gstin)) throw new BadRequestException("This GSTIN isn't right. Check each character against your GST certificate.");
  if (rate > 40) throw new BadRequestException('Enter a GST rate up to 40.');
}
