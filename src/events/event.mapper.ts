type TicketTypeRecord = {
  id: string;
  name: string;
  description: string | null;
  priceMinor: number;
  currency: string;
  minPerOrder: number;
  maxPerOrder: number;
  salesStartAt: Date | null;
  salesEndAt: Date | null;
  sortOrder: number;
  inventory?: {
    totalQuantity: number;
    reservedQuantity: number;
    soldQuantity: number;
  } | null;
};

type EventRecord = {
  id: string;
  title: string;
  slug: string;
  summary: string | null;
  description: string | null;
  coverImageUrl: string | null;
  status: string;
  startsAt: Date;
  endsAt: Date;
  salesStartAt: Date;
  salesEndAt: Date;
  publishedAt: Date | null;
  organizer: { id: string; name: string; slug: string };
  venue: {
    id: string;
    name: string;
    addressLine1: string;
    city: string;
    state: string | null;
    country: string;
    timezone: string;
  };
  category: { id: string; name: string; slug: string };
  ticketTypes: TicketTypeRecord[];
};

export function toPublicEvent(event: EventRecord) {
  return {
    id: event.id,
    title: event.title,
    slug: event.slug,
    summary: event.summary,
    description: event.description,
    coverImageUrl: event.coverImageUrl,
    status: event.status,
    startsAt: event.startsAt,
    endsAt: event.endsAt,
    salesStartAt: event.salesStartAt,
    salesEndAt: event.salesEndAt,
    organizer: {
      name: event.organizer.name,
      slug: event.organizer.slug,
    },
    venue: {
      name: event.venue.name,
      addressLine1: event.venue.addressLine1,
      city: event.venue.city,
      state: event.venue.state,
      country: event.venue.country,
      timezone: event.venue.timezone,
    },
    category: event.category,
    ticketTypes: event.ticketTypes.map((ticketType) => ({
      id: ticketType.id,
      name: ticketType.name,
      description: ticketType.description,
      priceMinor: ticketType.priceMinor,
      currency: ticketType.currency,
      minPerOrder: ticketType.minPerOrder,
      maxPerOrder: ticketType.maxPerOrder,
      salesStartAt: ticketType.salesStartAt,
      salesEndAt: ticketType.salesEndAt,
      availableQuantity: remaining(ticketType),
    })),
  };
}

export function toManagedEvent(event: EventRecord) {
  return {
    ...toPublicEvent(event),
    publishedAt: event.publishedAt,
    organizer: event.organizer,
    venue: event.venue,
    ticketTypes: event.ticketTypes.map((ticketType) => ({
      id: ticketType.id,
      name: ticketType.name,
      description: ticketType.description,
      priceMinor: ticketType.priceMinor,
      currency: ticketType.currency,
      minPerOrder: ticketType.minPerOrder,
      maxPerOrder: ticketType.maxPerOrder,
      salesStartAt: ticketType.salesStartAt,
      salesEndAt: ticketType.salesEndAt,
      sortOrder: ticketType.sortOrder,
      inventory: ticketType.inventory
        ? {
            totalQuantity: ticketType.inventory.totalQuantity,
            reservedQuantity: ticketType.inventory.reservedQuantity,
            soldQuantity: ticketType.inventory.soldQuantity,
            availableQuantity: remaining(ticketType),
          }
        : null,
    })),
  };
}

function remaining(ticketType: TicketTypeRecord): number {
  if (!ticketType.inventory) {
    return 0;
  }
  return Math.max(
    0,
    ticketType.inventory.totalQuantity -
      ticketType.inventory.reservedQuantity -
      ticketType.inventory.soldQuantity,
  );
}
