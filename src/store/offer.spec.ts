import { readFileSync } from 'node:fs';
import { priceCart } from './offer.js';

// The booking site runs the same cases against its own priceCart, so the page and the server can't drift apart unnoticed.
type Args = Parameters<typeof priceCart>;
type Case = { name: string; tickets: Args[0]; chosen: Args[1]; settings: Args[2]; code: string; left: Record<string, number>; sums: ReturnType<typeof priceCart> };
const { now, cases } = JSON.parse(readFileSync(new URL('../../test/price-cases.json', import.meta.url), 'utf8')) as { now: string; cases: Case[] };

describe('priceCart', () => {
  it.each(cases)('$name', ({ tickets, chosen, settings, code, left, sums }) => {
    expect(priceCart(tickets, chosen, settings, code, now, left)).toEqual(sums);
  });
});
