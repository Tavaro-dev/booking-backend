import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../src/generated/prisma/client.js';
import {
  createPublishedFixtureEvent,
  ensureOrganizerCatalog,
} from './e2e-catalog.js';

const databaseUrl =
  process.env.DATABASE_URL ??
  'postgresql://booking:booking@localhost:5432/booking';

describe('Database schema constraints (e2e)', () => {
  const prisma = new PrismaClient({
    adapter: new PrismaPg({ connectionString: databaseUrl }),
  });
  let eventId: string;
  let ticketTypeId: string;
  let vipInventoryId: string;

  beforeAll(async () => {
    const organizer = await prisma.organizer.findUniqueOrThrow({
      where: { slug: 'navedhana-live' },
    });
    const { venue, category } = await ensureOrganizerCatalog(
      prisma,
      organizer.id,
    );
    const published = await createPublishedFixtureEvent(prisma, {
      organizerId: organizer.id,
      venueId: venue.id,
      categoryId: category.id,
      title: 'E2E Schema Night',
      slug: `e2e-schema-${Date.now()}`,
    });
    eventId = published.event.id;
    ticketTypeId = published.ticketType.id;
    const vip = await prisma.ticketType.create({
      data: {
        eventId,
        name: 'VIP',
        priceMinor: 399900,
        maxPerOrder: 2,
      },
    });
    const vipInventory = await prisma.ticketInventory.create({
      data: { ticketTypeId: vip.id, totalQuantity: 10 },
    });
    vipInventoryId = vipInventory.id;
  });

  afterAll(async () => {
    if (eventId) {
      await prisma.checkIn.deleteMany({ where: { eventId } });
      await prisma.ticket.deleteMany({ where: { eventId } });
      await prisma.booking.deleteMany({ where: { eventId } });
      await prisma.ticketInventory.deleteMany({
        where: { ticketType: { eventId } },
      });
      await prisma.ticketType.deleteMany({ where: { eventId } });
      await prisma.event.deleteMany({ where: { id: eventId } });
    }
    await prisma.$disconnect();
  });

  it('has seeded roles, logins, and organizer', async () => {
    const [roles, organizer, users] = await Promise.all([
      prisma.role.count(),
      prisma.organizer.findUnique({ where: { slug: 'navedhana-live' } }),
      prisma.user.count({
        where: { email: { endsWith: '@booking.local' } },
      }),
    ]);

    expect(roles).toBe(6);
    expect(organizer?.status).toBe('ACTIVE');
    expect(users).toBe(6);
  });

  it('rejects a duplicate user email', async () => {
    await expect(
      prisma.user.create({
        data: {
          email: 'customer@booking.local',
          passwordHash: 'duplicate',
          firstName: 'Dup',
          lastName: 'User',
        },
      }),
    ).rejects.toThrow();
  });

  it('rejects inventory that would oversell', async () => {
    const inventory = await prisma.ticketInventory.findUniqueOrThrow({
      where: { id: vipInventoryId },
    });

    await expect(
      prisma.ticketInventory.update({
        where: { id: inventory.id },
        data: {
          reservedQuantity: inventory.totalQuantity,
          soldQuantity: 1,
        },
      }),
    ).rejects.toThrow();
  });

  it('rejects a booking item with a missing ticket type', async () => {
    const bookingUser = await prisma.user.findUniqueOrThrow({
      where: { email: 'customer@booking.local' },
    });

    const booking = await prisma.booking.create({
      data: {
        userId: bookingUser.id,
        eventId,
        status: 'PENDING',
        subtotalMinor: 1000,
        totalMinor: 1000,
        idempotencyKey: `schema-fk-${Date.now()}`,
      },
    });

    await expect(
      prisma.bookingItem.create({
        data: {
          bookingId: booking.id,
          ticketTypeId: '0193a0a0-0000-7000-8000-999999999999',
          quantity: 1,
          unitPriceMinor: 1000,
          totalMinor: 1000,
        },
      }),
    ).rejects.toThrow();

    await prisma.booking.delete({ where: { id: booking.id } });
  });

  it('allows only one successful check-in per ticket', async () => {
    const customer = await prisma.user.findUniqueOrThrow({
      where: { email: 'customer@booking.local' },
    });
    const gate = await prisma.user.findUniqueOrThrow({
      where: { email: 'gate@booking.local' },
    });
    const ticketType = await prisma.ticketType.findUniqueOrThrow({
      where: { id: ticketTypeId },
    });

    const booking = await prisma.booking.create({
      data: {
        userId: customer.id,
        eventId,
        status: 'CONFIRMED',
        subtotalMinor: ticketType.priceMinor,
        totalMinor: ticketType.priceMinor,
        idempotencyKey: `schema-checkin-${Date.now()}`,
        confirmedAt: new Date(),
        items: {
          create: {
            ticketTypeId: ticketType.id,
            quantity: 1,
            unitPriceMinor: ticketType.priceMinor,
            totalMinor: ticketType.priceMinor,
          },
        },
      },
      include: { items: true },
    });

    const ticket = await prisma.ticket.create({
      data: {
        bookingId: booking.id,
        bookingItemId: booking.items[0].id,
        eventId,
        ticketTypeId: ticketType.id,
        userId: customer.id,
        tokenHash: `schema-token-${Date.now()}`,
        status: 'VALID',
      },
    });

    await prisma.checkIn.create({
      data: {
        ticketId: ticket.id,
        eventId,
        staffUserId: gate.id,
        result: 'SUCCESS',
      },
    });

    await expect(
      prisma.checkIn.create({
        data: {
          ticketId: ticket.id,
          eventId,
          staffUserId: gate.id,
          result: 'SUCCESS',
        },
      }),
    ).rejects.toThrow();

    await prisma.checkIn.deleteMany({ where: { ticketId: ticket.id } });
    await prisma.ticket.delete({ where: { id: ticket.id } });
    await prisma.booking.delete({ where: { id: booking.id } });
  });
});
