import { applyDiscount, calculateDiscountMinor } from './coupon-math.js';

describe('coupon math', () => {
  it('applies a percentage discount with a maximum cap', () => {
    expect(
      calculateDiscountMinor({
        discountType: 'PERCENTAGE',
        discountValue: 10,
        subtotalMinor: 149900,
        maxDiscountMinor: 10000,
      }),
    ).toBe(10000);
  });

  it('never discounts more than the subtotal', () => {
    expect(
      applyDiscount(5000, 9000),
    ).toEqual({ discountMinor: 5000, totalMinor: 0 });
  });

  it('applies a fixed discount in minor units', () => {
    expect(
      calculateDiscountMinor({
        discountType: 'FIXED',
        discountValue: 25000,
        subtotalMinor: 149900,
      }),
    ).toBe(25000);
  });
});
