import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Redis } from 'ioredis';
import { Prisma, type EventStatus } from '../generated/prisma/client.js';
import { REDIS } from '../infrastructure/redis/redis.constants.js';
import { pageParams, pageResult } from '../common/pagination.js';
import { slugify, withSlugSuffix } from '../common/slug.js';
import { PrismaService } from '../prisma/prisma.service.js';
import type { AuthUser } from '../auth/types/auth-user.js';
import { OrganizerAccessService } from '../organizers/organizer-access.service.js';
import type { CreateCategoryDto } from './dto/create-category.dto.js';
import type { CreateEventDto } from './dto/create-event.dto.js';
import type { CreateTicketTypeDto } from './dto/create-ticket-type.dto.js';
import type { EventQueryDto } from './dto/event-query.dto.js';
import type { UpdateEventDto } from './dto/update-event.dto.js';
import type { UpdateTicketTypeDto } from './dto/update-ticket-type.dto.js';
import { eventDateError } from './event-dates.js';
import { toManagedEvent, toPublicEvent } from './event.mapper.js';

const EVENT_INCLUDE = {
  organizer: { select: { id: true, name: true, slug: true } },
  venue: {
    select: {
      id: true,
      name: true,
      addressLine1: true,
      city: true,
      state: true,
      country: true,
      timezone: true,
    },
  },
  category: { select: { id: true, name: true, slug: true } },
  ticketTypes: {
    include: { inventory: true },
    orderBy: { sortOrder: 'asc' as const },
  },
} satisfies Prisma.EventInclude;

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Not for a link or password only, and past the moment it goes live. */
const listed = (): Prisma.EventWhereInput[] => [
  { OR: [{ goesLiveAt: null }, { goesLiveAt: { lte: new Date() } }] },
  {
    OR: [
      { settings: { path: ['access'], equals: 'public' } },
      { settings: { path: ['access'], equals: Prisma.DbNull } }, // made before events could be hidden
    ],
  },
];

@Injectable()
export class EventsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: OrganizerAccessService,
    private readonly config: ConfigService,
    @Inject(REDIS) private readonly redis: Redis,
  ) {}

  listCategories() {
    return this.prisma.eventCategory.findMany({
      orderBy: { name: 'asc' },
      select: { id: true, name: true, slug: true, description: true },
    });
  }

  async createCategory(dto: CreateCategoryDto) {
    const slug = await this.allocateCategorySlug(slugify(dto.name));
    try {
      return await this.prisma.eventCategory.create({
        data: {
          name: dto.name.trim(),
          slug,
          description: dto.description?.trim(),
        },
        select: { id: true, name: true, slug: true, description: true },
      });
    } catch (error) {
      if (this.isUniqueViolation(error)) {
        throw new ConflictException('Category already exists');
      }
      throw error;
    }
  }

  async listPublic(query: EventQueryDto) {
    const cacheKey = await this.catalogCacheKey('list', query);
    const cached = await this.readCatalogCache<ReturnType<typeof pageResult>>(
      cacheKey,
    );
    if (cached) {
      return cached;
    }
    const { page, limit, skip } = pageParams(query);
    const where = this.publicWhere(query);
    const total = await this.prisma.event.count({ where });
    const events = await this.prisma.event.findMany({
      where,
      include: EVENT_INCLUDE,
      orderBy: { startsAt: 'asc' },
      skip,
      take: limit,
    });

    const result = pageResult(
      events.map((event) => toPublicEvent(event)),
      total,
      page,
      limit,
    );
    await this.writeCatalogCache(cacheKey, result);
    return result;
  }

  async getPublic(idOrSlug: string) {
    const cacheKey = await this.catalogCacheKey('detail', { idOrSlug });
    const cached = await this.readCatalogCache<ReturnType<typeof toPublicEvent>>(
      cacheKey,
    );
    if (cached) {
      return cached;
    }
    const event = await this.prisma.event.findFirst({
      where: {
        status: 'PUBLISHED',
        organizer: { status: 'ACTIVE' },
        ...(UUID_PATTERN.test(idOrSlug)
          ? { id: idOrSlug }
          : { slug: idOrSlug }),
        AND: listed(),
      },
      include: EVENT_INCLUDE,
    });
    if (!event) {
      throw new NotFoundException('Event not found');
    }
    const payload = toPublicEvent(event);
    await this.writeCatalogCache(cacheKey, payload);
    return payload;
  }

  async listManaged(user: AuthUser, organizerId: string, query: EventQueryDto) {
    await this.access.requirePermission(user, organizerId, 'events.manage');
    const { page, limit, skip } = pageParams(query);
    const where: Prisma.EventWhereInput = {
      organizerId,
      ...(query.q
        ? {
            OR: [
              { title: { contains: query.q, mode: 'insensitive' } },
              { summary: { contains: query.q, mode: 'insensitive' } },
            ],
          }
        : {}),
    };
    const total = await this.prisma.event.count({ where });
    const events = await this.prisma.event.findMany({
      where,
      include: EVENT_INCLUDE,
      orderBy: { startsAt: 'desc' },
      skip,
      take: limit,
    });
    return pageResult(
      events.map((event) => toManagedEvent(event)),
      total,
      page,
      limit,
    );
  }

  async getManaged(user: AuthUser, organizerId: string, eventId: string) {
    await this.access.requirePermission(user, organizerId, 'events.manage');
    return toManagedEvent(await this.requireOrganizerEvent(organizerId, eventId));
  }

  async create(user: AuthUser, organizerId: string, dto: CreateEventDto) {
    await this.access.requirePermission(user, organizerId, 'events.manage');
    this.assertDates(dto);
    await this.requireOwnedVenue(organizerId, dto.venueId);
    await this.requireCategory(dto.categoryId);

    const slug = await this.allocateEventSlug(slugify(dto.title));
    const event = await this.prisma.$transaction(async (tx) => {
      const created = await tx.event.create({
        data: {
          organizerId,
          venueId: dto.venueId,
          categoryId: dto.categoryId,
          title: dto.title.trim(),
          slug,
          summary: dto.summary?.trim(),
          description: dto.description?.trim(),
          coverImageUrl: dto.coverImageUrl,
          status: 'DRAFT',
          startsAt: new Date(dto.startsAt),
          endsAt: new Date(dto.endsAt),
          salesStartAt: new Date(dto.salesStartAt),
          salesEndAt: new Date(dto.salesEndAt),
        },
      });

      for (const [index, ticketType] of (dto.ticketTypes ?? []).entries()) {
        await this.insertTicketType(tx, created.id, ticketType, index);
      }

      return tx.event.findUniqueOrThrow({
        where: { id: created.id },
        include: EVENT_INCLUDE,
      });
    });

    return toManagedEvent(event);
  }

  async update(
    user: AuthUser,
    organizerId: string,
    eventId: string,
    dto: UpdateEventDto,
  ) {
    await this.access.requirePermission(user, organizerId, 'events.manage');
    const event = await this.requireOrganizerEvent(organizerId, eventId);
    this.assertEditable(event.status);

    if (event.status === 'PUBLISHED') {
      this.assertPublishedPatch(dto);
    }

    if (dto.venueId) {
      await this.requireOwnedVenue(organizerId, dto.venueId);
    }
    if (dto.categoryId) {
      await this.requireCategory(dto.categoryId);
    }

    const nextWindow = {
      startsAt: dto.startsAt ? new Date(dto.startsAt) : event.startsAt,
      endsAt: dto.endsAt ? new Date(dto.endsAt) : event.endsAt,
      salesStartAt: dto.salesStartAt
        ? new Date(dto.salesStartAt)
        : event.salesStartAt,
      salesEndAt: dto.salesEndAt ? new Date(dto.salesEndAt) : event.salesEndAt,
    };
    this.assertDates(nextWindow);

    const updated = await this.prisma.event.update({
      where: { id: event.id },
      data: {
        ...(dto.title ? { title: dto.title.trim() } : {}),
        ...(dto.summary !== undefined ? { summary: dto.summary.trim() } : {}),
        ...(dto.description !== undefined
          ? { description: dto.description.trim() }
          : {}),
        ...(dto.coverImageUrl !== undefined
          ? { coverImageUrl: dto.coverImageUrl }
          : {}),
        ...(dto.categoryId ? { categoryId: dto.categoryId } : {}),
        ...(dto.venueId ? { venueId: dto.venueId } : {}),
        ...(dto.startsAt ? { startsAt: nextWindow.startsAt } : {}),
        ...(dto.endsAt ? { endsAt: nextWindow.endsAt } : {}),
        ...(dto.salesStartAt ? { salesStartAt: nextWindow.salesStartAt } : {}),
        ...(dto.salesEndAt ? { salesEndAt: nextWindow.salesEndAt } : {}),
      },
      include: EVENT_INCLUDE,
    });

    if (event.status === 'PUBLISHED') {
      await this.bumpCatalogVersion();
    }

    return toManagedEvent(updated);
  }

  async remove(user: AuthUser, organizerId: string, eventId: string) {
    await this.access.requirePermission(user, organizerId, 'events.manage');
    const event = await this.requireOrganizerEvent(organizerId, eventId);
    if (event.status !== 'DRAFT' && event.status !== 'UNPUBLISHED') {
      throw new BadRequestException('Only draft or unpublished events can be deleted');
    }
    const bookings = await this.prisma.booking.count({
      where: { eventId: event.id },
    });
    if (bookings > 0) {
      throw new ConflictException('Events with bookings cannot be deleted');
    }
    await this.prisma.event.delete({ where: { id: event.id } });
    return { message: 'Event deleted' };
  }

  async publish(user: AuthUser, organizerId: string, eventId: string) {
    await this.access.requirePermission(user, organizerId, 'events.manage');
    const event = await this.requireOrganizerEvent(organizerId, eventId);
    if (event.status !== 'DRAFT' && event.status !== 'UNPUBLISHED') {
      throw new BadRequestException('Only draft or unpublished events can be published');
    }
    this.assertDates(event);
    if (event.ticketTypes.length === 0) {
      throw new BadRequestException('Publish requires at least one ticket type');
    }

    const updated = await this.prisma.event.update({
      where: { id: event.id },
      data: { status: 'PUBLISHED', publishedAt: new Date() },
      include: EVENT_INCLUDE,
    });
    await this.bumpCatalogVersion();
    return toManagedEvent(updated);
  }

  async unpublish(user: AuthUser, organizerId: string, eventId: string) {
    await this.access.requirePermission(user, organizerId, 'events.manage');
    const event = await this.requireOrganizerEvent(organizerId, eventId);
    if (event.status !== 'PUBLISHED') {
      throw new BadRequestException('Only published events can be unpublished');
    }
    const updated = await this.prisma.event.update({
      where: { id: event.id },
      data: { status: 'UNPUBLISHED' },
      include: EVENT_INCLUDE,
    });
    await this.bumpCatalogVersion();
    return toManagedEvent(updated);
  }

  async addTicketType(
    user: AuthUser,
    organizerId: string,
    eventId: string,
    dto: CreateTicketTypeDto,
  ) {
    await this.access.requirePermission(user, organizerId, 'events.manage');
    const event = await this.requireOrganizerEvent(organizerId, eventId);
    this.assertCatalogMutable(event.status);
    await this.prisma.$transaction((tx) =>
      this.insertTicketType(tx, event.id, dto, event.ticketTypes.length),
    );
    if (event.status === 'PUBLISHED') {
      await this.bumpCatalogVersion();
    }
    return this.getManaged(user, organizerId, eventId);
  }

  async updateTicketType(
    user: AuthUser,
    organizerId: string,
    eventId: string,
    ticketTypeId: string,
    dto: UpdateTicketTypeDto,
  ) {
    await this.access.requirePermission(user, organizerId, 'events.manage');
    const event = await this.requireOrganizerEvent(organizerId, eventId);
    this.assertCatalogMutable(event.status);
    const ticketType = event.ticketTypes.find((row) => row.id === ticketTypeId);
    if (!ticketType?.inventory) {
      throw new NotFoundException('Ticket type not found');
    }

    const minPerOrder = dto.minPerOrder ?? ticketType.minPerOrder;
    const maxPerOrder = dto.maxPerOrder ?? ticketType.maxPerOrder;
    if (maxPerOrder < minPerOrder) {
      throw new BadRequestException('maxPerOrder must be at least minPerOrder');
    }

    if (
      dto.totalQuantity !== undefined &&
      dto.totalQuantity <
        ticketType.inventory.reservedQuantity + ticketType.inventory.soldQuantity
    ) {
      throw new BadRequestException(
        'totalQuantity cannot be below reserved plus sold tickets',
      );
    }

    if (
      event.status === 'PUBLISHED' &&
      dto.priceMinor !== undefined &&
      ticketType.inventory.soldQuantity > 0
    ) {
      throw new BadRequestException(
        'Ticket prices cannot change after tickets have sold',
      );
    }

    await this.prisma.$transaction([
      this.prisma.ticketType.update({
        where: { id: ticketType.id },
        data: {
          ...(dto.name ? { name: dto.name.trim() } : {}),
          ...(dto.description !== undefined
            ? { description: dto.description.trim() }
            : {}),
          ...(dto.priceMinor !== undefined ? { priceMinor: dto.priceMinor } : {}),
          ...(dto.minPerOrder !== undefined
            ? { minPerOrder: dto.minPerOrder }
            : {}),
          ...(dto.maxPerOrder !== undefined
            ? { maxPerOrder: dto.maxPerOrder }
            : {}),
          ...(dto.salesStartAt
            ? { salesStartAt: new Date(dto.salesStartAt) }
            : {}),
          ...(dto.salesEndAt ? { salesEndAt: new Date(dto.salesEndAt) } : {}),
        },
      }),
      ...(dto.totalQuantity !== undefined
        ? [
            this.prisma.ticketInventory.update({
              where: { ticketTypeId: ticketType.id },
              data: {
                totalQuantity: dto.totalQuantity,
                version: { increment: 1 },
              },
            }),
          ]
        : []),
    ]);

    if (event.status === 'PUBLISHED') {
      await this.bumpCatalogVersion();
    }
    return this.getManaged(user, organizerId, eventId);
  }

  async removeTicketType(
    user: AuthUser,
    organizerId: string,
    eventId: string,
    ticketTypeId: string,
  ) {
    await this.access.requirePermission(user, organizerId, 'events.manage');
    const event = await this.requireOrganizerEvent(organizerId, eventId);
    this.assertCatalogMutable(event.status);
    const ticketType = event.ticketTypes.find((row) => row.id === ticketTypeId);
    if (!ticketType) {
      throw new NotFoundException('Ticket type not found');
    }
    if ((ticketType.inventory?.soldQuantity ?? 0) > 0) {
      throw new ConflictException('Sold ticket types cannot be deleted');
    }
    await this.prisma.ticketType.delete({ where: { id: ticketType.id } });
    if (event.status === 'PUBLISHED') {
      await this.bumpCatalogVersion();
    }
    return this.getManaged(user, organizerId, eventId);
  }

  private publicWhere(query: EventQueryDto): Prisma.EventWhereInput {
    return {
      status: 'PUBLISHED',
      organizer: { status: 'ACTIVE' },
      AND: listed(),
      ...(query.organizerId ? { organizerId: query.organizerId } : {}),
      ...(query.q
        ? {
            OR: [
              { title: { contains: query.q, mode: 'insensitive' } },
              { summary: { contains: query.q, mode: 'insensitive' } },
            ],
          }
        : {}),
      ...(query.category
        ? {
            category: UUID_PATTERN.test(query.category)
              ? { id: query.category }
              : { slug: query.category },
          }
        : {}),
      ...(query.city
        ? { venue: { city: { equals: query.city, mode: 'insensitive' } } }
        : {}),
      ...(query.startsFrom || query.startsTo
        ? {
            startsAt: {
              ...(query.startsFrom ? { gte: new Date(query.startsFrom) } : {}),
              ...(query.startsTo ? { lte: new Date(query.startsTo) } : {}),
            },
          }
        : {}),
    };
  }

  private async requireOrganizerEvent(organizerId: string, eventId: string) {
    const event = await this.prisma.event.findFirst({
      where: { id: eventId, organizerId },
      include: EVENT_INCLUDE,
    });
    if (!event) {
      throw new NotFoundException('Event not found');
    }
    return event;
  }

  private async requireOwnedVenue(organizerId: string, venueId: string) {
    const venue = await this.prisma.venue.findFirst({
      where: { id: venueId, organizerId },
    });
    if (!venue) {
      throw new BadRequestException('Venue must belong to this organizer');
    }
  }

  private async requireCategory(categoryId: string) {
    const category = await this.prisma.eventCategory.findUnique({
      where: { id: categoryId },
    });
    if (!category) {
      throw new BadRequestException('Unknown event category');
    }
  }

  private async insertTicketType(
    tx: Prisma.TransactionClient,
    eventId: string,
    dto: CreateTicketTypeDto,
    sortOrder: number,
  ) {
    const minPerOrder = dto.minPerOrder ?? 1;
    const maxPerOrder = dto.maxPerOrder ?? 10;
    if (maxPerOrder < minPerOrder) {
      throw new BadRequestException('maxPerOrder must be at least minPerOrder');
    }

    try {
      const ticketType = await tx.ticketType.create({
        data: {
          eventId,
          name: dto.name.trim(),
          description: dto.description?.trim(),
          priceMinor: dto.priceMinor,
          minPerOrder,
          maxPerOrder,
          salesStartAt: dto.salesStartAt ? new Date(dto.salesStartAt) : null,
          salesEndAt: dto.salesEndAt ? new Date(dto.salesEndAt) : null,
          sortOrder,
        },
      });
      await tx.ticketInventory.create({
        data: {
          ticketTypeId: ticketType.id,
          totalQuantity: dto.totalQuantity,
        },
      });
    } catch (error) {
      if (this.isUniqueViolation(error)) {
        throw new ConflictException('Ticket type name already exists');
      }
      throw error;
    }
  }

  private assertDates(window: {
    startsAt: string | Date;
    endsAt: string | Date;
    salesStartAt: string | Date;
    salesEndAt: string | Date;
  }) {
    const error = eventDateError({
      startsAt: new Date(window.startsAt),
      endsAt: new Date(window.endsAt),
      salesStartAt: new Date(window.salesStartAt),
      salesEndAt: new Date(window.salesEndAt),
    });
    if (error) {
      throw new BadRequestException(error);
    }
  }

  private assertEditable(status: EventStatus) {
    if (status === 'CANCELLED' || status === 'COMPLETED') {
      throw new BadRequestException('Cancelled or completed events cannot be edited');
    }
  }

  private assertPublishedPatch(dto: UpdateEventDto) {
    if (
      dto.startsAt ||
      dto.endsAt ||
      dto.venueId ||
      dto.categoryId ||
      dto.salesStartAt
    ) {
      throw new BadRequestException(
        'Published events cannot change schedule, venue, or category',
      );
    }
  }

  private assertCatalogMutable(status: EventStatus) {
    if (status === 'CANCELLED' || status === 'COMPLETED') {
      throw new BadRequestException(
        'Ticket types cannot be changed on cancelled or completed events',
      );
    }
  }

  private async allocateEventSlug(base: string): Promise<string> {
    for (let attempt = 1; attempt < 50; attempt += 1) {
      const slug = withSlugSuffix(base, attempt);
      const existing = await this.prisma.event.findUnique({ where: { slug } });
      if (!existing) {
        return slug;
      }
    }
    throw new ConflictException('Unable to allocate an event slug');
  }

  private async allocateCategorySlug(base: string): Promise<string> {
    for (let attempt = 1; attempt < 50; attempt += 1) {
      const slug = withSlugSuffix(base, attempt);
      const existing = await this.prisma.eventCategory.findUnique({
        where: { slug },
      });
      if (!existing) {
        return slug;
      }
    }
    throw new ConflictException('Unable to allocate a category slug');
  }

  private isUniqueViolation(error: unknown): boolean {
    return (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      (error as { code?: string }).code === 'P2002'
    );
  }

  private catalogCacheEnabled(): boolean {
    return this.config.get<string>('NODE_ENV') !== 'test';
  }

  private async catalogCacheKey(
    kind: string,
    payload: unknown,
  ): Promise<string> {
    let version = '0';
    try {
      version = (await this.redis.get('events:catalog:version')) ?? '0';
    } catch {
      version = '0';
    }
    return `events:catalog:${version}:${kind}:${JSON.stringify(payload)}`;
  }

  private async readCatalogCache<T>(key: string): Promise<T | null> {
    if (!this.catalogCacheEnabled()) {
      return null;
    }
    try {
      const raw = await this.redis.get(key);
      return raw ? (JSON.parse(raw) as T) : null;
    } catch {
      return null;
    }
  }

  private async writeCatalogCache(key: string, value: unknown): Promise<void> {
    if (!this.catalogCacheEnabled()) {
      return;
    }
    try {
      const ttl = this.config.get<number>('EVENT_CACHE_TTL_SECONDS') ?? 15;
      await this.redis.set(key, JSON.stringify(value), 'EX', ttl);
    } catch {
      // Catalog reads fall back to PostgreSQL when Redis is unavailable.
    }
  }

  private async bumpCatalogVersion(): Promise<void> {
    try {
      await this.redis.incr('events:catalog:version');
    } catch {
      // Catalog reads fall back to PostgreSQL when Redis is unavailable.
    }
  }
}
