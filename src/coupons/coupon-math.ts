export type CouponDiscountType = 'FIXED' | 'PERCENTAGE';

export function calculateDiscountMinor(input: {
  discountType: CouponDiscountType;
  discountValue: number;
  subtotalMinor: number;
  maxDiscountMinor?: number | null;
}): number {
  if (input.subtotalMinor <= 0) {
    return 0;
  }

  const raw =
    input.discountType === 'FIXED'
      ? input.discountValue
      : Math.floor((input.subtotalMinor * input.discountValue) / 100);
  const capped =
    input.maxDiscountMinor == null
      ? raw
      : Math.min(raw, input.maxDiscountMinor);
  return Math.max(0, Math.min(capped, input.subtotalMinor));
}

export function applyDiscount(
  subtotalMinor: number,
  discountMinor: number,
): { discountMinor: number; totalMinor: number } {
  const applied = Math.max(0, Math.min(discountMinor, subtotalMinor));
  return {
    discountMinor: applied,
    totalMinor: subtotalMinor - applied,
  };
}
