import { eventDateError } from './event-dates.js';

const startsAt = new Date('2027-03-20T13:30:00.000Z');
const endsAt = new Date('2027-03-20T17:30:00.000Z');
const salesStartAt = new Date('2026-12-01T00:00:00.000Z');
const salesEndAt = new Date('2027-03-20T12:00:00.000Z');

describe('eventDateError', () => {
  it('accepts a sales window that closes before the event starts', () => {
    expect(
      eventDateError({ startsAt, endsAt, salesStartAt, salesEndAt }),
    ).toBeUndefined();
  });

  it('rejects an event that ends before it starts', () => {
    expect(
      eventDateError({
        startsAt,
        endsAt: startsAt,
        salesStartAt,
        salesEndAt,
      }),
    ).toMatch(/endsAt/);
  });

  it('rejects sales that continue after the event starts', () => {
    expect(
      eventDateError({
        startsAt,
        endsAt,
        salesStartAt,
        salesEndAt: new Date('2027-03-20T14:00:00.000Z'),
      }),
    ).toMatch(/salesEndAt/);
  });
});
