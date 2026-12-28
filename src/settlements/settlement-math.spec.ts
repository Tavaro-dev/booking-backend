import { commissionMinor, lateRefund, settlementTotals } from './settlement-math.js';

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

  it('takes a refund after the payout off the next one, and gives its commission back', () => {
    expect(lateRefund({ paidOut: 100000, commission: 10000, late: 40000 })).toEqual({ grossMinor: 0, refundMinor: 40000, commissionMinor: -4000, netMinor: -36000 });
    expect(lateRefund({ paidOut: 100000, commission: 10000, late: 100000 }).netMinor).toBe(-90000); // all that was paid out
    expect(lateRefund({ paidOut: 100000, commission: 0, late: 1 })).toMatchObject({ commissionMinor: 0, netMinor: -1 });
  });
});
