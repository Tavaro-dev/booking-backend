import { toPublicEvent } from './event.mapper.js';

describe('toPublicEvent', () => {
  it('omits organizer identifiers and inventory internals', () => {
    const mapped = toPublicEvent({
      id: 'event-1',
      title: 'Night',
      slug: 'night',
      summary: null,
      description: null,
      coverImageUrl: 'https://cdn.example.invalid/night.jpg',
      status: 'PUBLISHED',
      startsAt: new Date('2027-03-20T13:30:00.000Z'),
      endsAt: new Date('2027-03-20T17:30:00.000Z'),
      salesStartAt: new Date('2026-12-01T00:00:00.000Z'),
      salesEndAt: new Date('2027-03-20T12:00:00.000Z'),
      publishedAt: new Date('2026-12-01T00:00:00.000Z'),
      organizer: { id: 'org-1', name: 'Live', slug: 'live' },
      venue: {
        id: 'venue-1',
        name: 'Arena',
        addressLine1: '12 MG Road',
        city: 'Bengaluru',
        state: 'Karnataka',
        country: 'IN',
        timezone: 'Asia/Kolkata',
      },
      category: { id: 'cat-1', name: 'Concerts', slug: 'concerts' },
      ticketTypes: [
        {
          id: 'tt-1',
          name: 'GA',
          description: null,
          priceMinor: 149900,
          currency: 'INR',
          minPerOrder: 1,
          maxPerOrder: 6,
          salesStartAt: null,
          salesEndAt: null,
          sortOrder: 0,
          inventory: {
            totalQuantity: 10,
            reservedQuantity: 2,
            soldQuantity: 3,
          },
        },
      ],
    });

    expect(mapped.organizer).toEqual({ name: 'Live', slug: 'live' });
    expect(mapped).not.toHaveProperty('publishedAt');
    expect(mapped.ticketTypes[0]).not.toHaveProperty('inventory');
    expect(mapped.ticketTypes[0]?.availableQuantity).toBe(5);
    expect(JSON.stringify(mapped)).not.toContain('org-1');
  });
});
