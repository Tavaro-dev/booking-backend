export type EventDateWindow = {
  startsAt: Date;
  endsAt: Date;
  salesStartAt: Date;
  salesEndAt: Date;
};

export function eventDateError(window: EventDateWindow): string | undefined {
  if (!(window.startsAt instanceof Date) || Number.isNaN(window.startsAt.getTime())) {
    return 'startsAt must be a valid date';
  }
  if (window.endsAt.getTime() <= window.startsAt.getTime()) {
    return 'endsAt must be after startsAt';
  }
  if (window.salesEndAt.getTime() <= window.salesStartAt.getTime()) {
    return 'salesEndAt must be after salesStartAt';
  }
  if (window.salesEndAt.getTime() > window.startsAt.getTime()) {
    return 'salesEndAt must be on or before startsAt';
  }
  return undefined;
}
