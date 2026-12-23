import { commissionMinor, settlementTotals } from './settlement-math.js';

describe('settlement math', () => {
  it('computes commission from basis points on net sales', () => {
    expect(commissionMinor(100000, 1000)).toBe(10000);
    expect(
      settlementTotals({
        grossMinor: 149900,
        refundMinor: 49900,
        commissionBps: 1000,
      }),
    ).toEqual({
      grossMinor: 149900,
      refundMinor: 49900,
      commissionMinor: 10000,
      netMinor: 90000,
    });
  });
});
