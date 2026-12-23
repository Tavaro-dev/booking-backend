import { dateRange } from './date-range.js';

describe('dateRange', () => {
  it('returns undefined when no bounds are given', () => {
    expect(dateRange()).toBeUndefined();
  });

  it('builds inclusive Date bounds', () => {
    expect(
      dateRange('2026-12-01T00:00:00.000Z', '2026-12-31T23:59:59.000Z'),
    ).toEqual({
      gte: new Date('2026-12-01T00:00:00.000Z'),
      lte: new Date('2026-12-31T23:59:59.000Z'),
    });
  });
});
