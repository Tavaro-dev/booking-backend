export function commissionMinor(netSalesMinor: number, bps: number): number {
  if (netSalesMinor <= 0 || bps <= 0) {
    return 0;
  }
  return Math.floor((netSalesMinor * bps) / 10_000);
}

export function settlementTotals(input: {
  grossMinor: number;
  refundMinor: number;
  commissionBps: number;
}): {
  grossMinor: number;
  refundMinor: number;
  commissionMinor: number;
  netMinor: number;
} {
  const refundMinor = Math.min(input.refundMinor, input.grossMinor);
  const taxable = Math.max(0, input.grossMinor - refundMinor);
  const commission = commissionMinor(taxable, input.commissionBps);
  return {
    grossMinor: input.grossMinor,
    refundMinor,
    commissionMinor: commission,
    netMinor: taxable - commission,
  };
}
