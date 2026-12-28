import type { PrismaClient } from '../src/generated/prisma/client.js';

type CatalogPrisma = Pick<
  PrismaClient,
  'eventCategory' | 'venue' | 'event' | 'ticketType' | 'ticketInventory'
>;

export async function ensureOrganizerCatalog(
  prisma: CatalogPrisma,
  organizerId: string,
) {
  const category = await prisma.eventCategory.upsert({
    where: { slug: 'e2e-concerts' },
    update: { name: 'E2E Concerts' },
    create: {
      name: 'E2E Concerts',
      slug: 'e2e-concerts',
      description: 'Category created by booking e2e tests.',
    },
  });

  const existing = await prisma.venue.findFirst({
    where: { organizerId, city: 'Hyderabad' },
  });
  const venue =
    existing ??
    (await prisma.venue.create({
      data: {
        organizerId,
        name: 'E2E Arena',
        addressLine1: '1 Test Road',
        city: 'Hyderabad',
        state: 'Telangana',
        postalCode: '500001',
        country: 'IN',
        timezone: 'Asia/Kolkata',
        capacity: 1000,
      },
    }));

  return { venue, category };
}

export async function createPublishedFixtureEvent(
  prisma: CatalogPrisma,
  input: {
    organizerId: string;
    venueId: string;
    categoryId: string;
    title: string;
    slug: string;
    ticketName?: string;
    priceMinor?: number;
    totalQuantity?: number;
    maxPerOrder?: number;
    status?: 'PUBLISHED' | 'DRAFT';
  },
) {
  const event = await prisma.event.create({
    data: {
      organizerId: input.organizerId,
      venueId: input.venueId,
      categoryId: input.categoryId,
      title: input.title,
      slug: input.slug,
      status: input.status ?? 'PUBLISHED',
      startsAt: new Date('2027-12-20T13:30:00.000Z'),
      endsAt: new Date('2027-12-20T17:30:00.000Z'),
      salesStartAt: new Date('2026-12-01T00:00:00.000Z'),
      salesEndAt: new Date('2027-12-20T12:00:00.000Z'),
      publishedAt: input.status === 'DRAFT' ? null : new Date(),
    },
  });
  const ticketType = await prisma.ticketType.create({
    data: {
      eventId: event.id,
      name: input.ticketName ?? 'General Admission',
      priceMinor: input.priceMinor ?? 149900,
      maxPerOrder: input.maxPerOrder ?? 6,
    },
  });
  await prisma.ticketInventory.create({
    data: {
      ticketTypeId: ticketType.id,
      totalQuantity: input.totalQuantity ?? 50,
    },
  });
  return { event, ticketType };
}
