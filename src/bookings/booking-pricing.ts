export type PricedLine = {
  ticketTypeId: string;
  quantity: number;
  unitPriceMinor: number;
  totalMinor: number;
};

export function priceLines(
  lines: { ticketTypeId: string; quantity: number; unitPriceMinor: number }[],
): { items: PricedLine[]; subtotalMinor: number; totalMinor: number } {
  const items = lines.map((line) => ({
    ticketTypeId: line.ticketTypeId,
    quantity: line.quantity,
    unitPriceMinor: line.unitPriceMinor,
    totalMinor: line.unitPriceMinor * line.quantity,
  }));
  const subtotalMinor = items.reduce((sum, item) => sum + item.totalMinor, 0);
  return { items, subtotalMinor, totalMinor: subtotalMinor };
}

export function bookingFingerprint(
  eventId: string,
  items: { ticketTypeId: string; quantity: number }[],
  couponCode?: string,
): string {
  const normalized = [...items]
    .map((item) => `${item.ticketTypeId}:${item.quantity}`)
    .sort()
    .join('|');
  return `${eventId}|${normalized}|${couponCode?.trim().toUpperCase() ?? ''}`;
}
