import { bookingFingerprint, priceLines } from './booking-pricing.js';

describe('booking pricing', () => {
  it('calculates totals from server-side unit prices', () => {
    const priced = priceLines([
      { ticketTypeId: 'ga', quantity: 2, unitPriceMinor: 149900 },
      { ticketTypeId: 'vip', quantity: 1, unitPriceMinor: 399900 },
    ]);

    expect(priced.subtotalMinor).toBe(699700);
    expect(priced.totalMinor).toBe(699700);
    expect(priced.items[0]?.totalMinor).toBe(299800);
  });

  it('fingerprints the same items regardless of input order', () => {
    expect(
      bookingFingerprint('event-1', [
        { ticketTypeId: 'b', quantity: 1 },
        { ticketTypeId: 'a', quantity: 2 },
      ]),
    ).toBe(
      bookingFingerprint('event-1', [
        { ticketTypeId: 'a', quantity: 2 },
        { ticketTypeId: 'b', quantity: 1 },
      ]),
    );
  });
});
