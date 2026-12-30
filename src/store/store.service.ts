import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { Prisma } from '../generated/prisma/client.js';
import { hashToken } from '../auth/crypto/token-hash.js';
import { PasswordService } from '../auth/password.service.js';
import { SessionService } from '../auth/session.service.js';
import type { AuthUser } from '../auth/types/auth-user.js';
import { slugify } from '../common/slug.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { BookingMailService } from '../mail/booking-mail.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { PaymentsService } from '../payments/payments.service.js';
import { GateLiveService } from './gate-live.service.js';
import {
  bookingCode,
  MAX_HOLDS_PER_IP,
  MAX_PHOTO,
  MAX_TICKETS,
  photoType,
  readCode,
} from './codes.js';
import type { GuestOrderDto } from './dto/guest-order.dto.js';
import type {
  ManageCancelDto,
  ManageEventDto,
  ManageFormDto,
  ManageSlotDto,
  ManageTicketDto,
  StaffCreateDto,
} from './dto/manage.dto.js';
import {
  asked,
  indiaNow,
  isLive,
  parseRules,
  parseSettings,
  passFor,
  priceCart,
  publicSettings,
  readAnswers,
  saleState,
  type Answer,
  type Chosen,
  type Settings,
  type Sums,
} from './offer.js';

const PAID_BY = ['cash', 'upi', 'bank', 'cheque'];
const PHONE_LIST = 'Phone bookings';
/** What a held booking needs to say which tickets it has and how it was paid. */
const HELD = { items: true, slot: { select: { startsAt: true } }, payments: { orderBy: { createdAt: 'desc' }, take: 1 } } as const satisfies Prisma.BookingInclude;
type HeldBooking = Prisma.BookingGetPayload<{ include: typeof HELD }>;
const HOLD_STATUSES = ['RESERVED', 'PAYMENT_PENDING', 'PAYMENT_FAILED'] as const;

function samePass(given: string, expected: string) {
  const left = Buffer.from(given);
  const right = Buffer.from(expected);
  return left.length === right.length && left.length > 0 && timingSafeEqual(left, right);
}

type TicketRow = {
  id: string;
  name: string;
  description: string | null;
  priceMinor: number;
  admits: number;
  quantity: number | null;
  rules: Prisma.JsonValue;
};

@Injectable()
export class StoreService {
  private readonly logger = new Logger(StoreService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly payments: PaymentsService,
    private readonly passwords: PasswordService,
    private readonly sessions: SessionService,
    private readonly config: ConfigService,
    private readonly live: GateLiveService,
    private readonly mail: BookingMailService,
    private readonly notifications: NotificationsService,
  ) {}

  async listBookable() {
    const events = await this.prisma.event.findMany({
      where: {
        status: 'PUBLISHED',
        organizer: { status: 'ACTIVE' },
        slots: { some: { startsAt: { gt: new Date() } } },
        ticketTypes: { some: {} },
        OR: [{ goesLiveAt: null }, { goesLiveAt: { lte: new Date() } }],
      },
      include: {
        slots: { where: { startsAt: { gt: new Date() } }, orderBy: { startsAt: 'asc' } },
        ticketTypes: { orderBy: { sortOrder: 'asc' } },
        venue: true,
        category: true,
      },
    });
    const mapped = [];
    for (const event of events) {
      const settings = parseSettings(event.settings);
      if (settings.access !== 'public') {
        continue;
      }
      mapped.push(await this.toBookable(event));
    }
    return mapped.sort(
      (a, b) =>
        Number(b.settings.pin) - Number(a.settings.pin) ||
        a.slots[0].startsAt.localeCompare(b.slots[0].startsAt),
    );
  }

  async getBookable(idOrSlug: string, pass = '') {
    const event = await this.prisma.event.findFirst({
      where: {
        status: 'PUBLISHED',
        organizer: { status: 'ACTIVE' },
        OR: [{ id: this.uuidOrNever(idOrSlug) }, { slug: idOrSlug }],
        AND: [{ OR: [{ goesLiveAt: null }, { goesLiveAt: { lte: new Date() } }] }],
      },
      include: {
        slots: { where: { startsAt: { gt: new Date() } }, orderBy: { startsAt: 'asc' } },
        ticketTypes: { orderBy: { sortOrder: 'asc' } },
        venue: true,
        category: true,
      },
    });
    if (!event || event.slots.length === 0 || event.ticketTypes.length === 0) {
      throw new NotFoundException('Event not found');
    }
    return this.toBookable(event, pass);
  }

  async landingFeed() {
    const events = await this.prisma.event.findMany({
      where: {
        status: 'PUBLISHED',
        slots: { some: {} },
        ticketTypes: { some: {} },
        OR: [{ goesLiveAt: null }, { goesLiveAt: { lte: new Date() } }],
      },
      include: {
        slots: { orderBy: { startsAt: 'asc' } },
        ticketTypes: { orderBy: { sortOrder: 'asc' } },
        venue: true,
        category: true,
      },
      orderBy: { startsAt: 'asc' },
    });
    return events
      .filter((event) => parseSettings(event.settings).access === 'public')
      .map((event) => ({
        id: event.slug,
        title: event.title,
        description: event.summary ?? event.description ?? '',
        about: event.about,
        category: event.category.name,
        venue: event.venue.name,
        duration: event.duration,
        imageSrc: event.imageId ? `/photos/${event.imageId}` : event.coverImageUrl,
        imageAlt: event.imageAlt || event.title,
        slots: event.slots.map((slot) => slot.startsAt.toISOString()),
        ticketTypes: event.ticketTypes
          .filter((type) => !parseRules(type.rules).hidden)
          .map((type) => ({
            id: type.id,
            name: type.name,
            description: type.description ?? '',
            price: type.priceMinor,
          })),
      }))
      .filter((event) => event.ticketTypes.length > 0);
  }

  async getPhoto(id: string, staff = false) {
    if (!/^[0-9a-f-]{36}$/i.test(id)) {
      return undefined;
    }
    const image = await this.prisma.eventImage.findUnique({ where: { id } });
    if (!image) {
      return undefined;
    }
    if (!staff) {
      const published = await this.prisma.event.findFirst({
        where: { imageId: id, status: 'PUBLISHED' },
        select: { id: true },
      });
      if (!published) {
        return undefined;
      }
    }
    return image;
  }

  async openEvent(idOrSlug: string, password: string) {
    const event = await this.prisma.event.findFirst({
      where: {
        status: 'PUBLISHED',
        OR: [{ id: this.uuidOrNever(idOrSlug) }, { slug: idOrSlug }],
      },
    });
    const hash = event ? parseSettings(event.settings).password : '';
    if (!hash || !(await this.passwords.verify(password.trim(), hash))) {
      return undefined;
    }
    return passFor(hash);
  }

  async useCode(idOrSlug: string, code: string, pass = '') {
    const event = await this.prisma.event.findFirst({
      where: {
        status: 'PUBLISHED',
        OR: [{ id: this.uuidOrNever(idOrSlug) }, { slug: idOrSlug }],
        AND: [{ OR: [{ goesLiveAt: null }, { goesLiveAt: { lte: new Date() } }] }],
      },
      include: { ticketTypes: { orderBy: { sortOrder: 'asc' } } },
    });
    if (!event || !isLive(event.goesLiveAt)) {
      return undefined;
    }
    const settings = parseSettings(event.settings);
    if (
      settings.access === 'password' &&
      !samePass(pass, passFor(settings.password))
    ) {
      return undefined;
    }
    const promo = settings.promos.find(
      (p) => p.kind === 'code' && p.name.toUpperCase() === code.trim().toUpperCase(),
    );
    if (!promo || saleState(promo, indiaNow()) !== 'live') {
      return undefined;
    }
    const left = await this.promosLeft(event.id, settings.promos);
    if (left[promo.id] === 0) {
      return undefined;
    }
    return {
      promo: { ...promo, limit: null },
      ticketTypes: promo.reveal
        ? event.ticketTypes
            .map((type) => this.toTicket(type))
            .filter((type) => type.rules.hidden)
        : [],
    };
  }

  paymentsOpen() {
    if (this.config.get<string>('NODE_ENV') === 'production') {
      return this.config.get<string>('PAYMENTS_MODE') === 'razorpay';
    }
    return true;
  }

  async placeGuestOrder(
    dto: GuestOrderDto,
    ip: string | undefined,
    pass = '',
  ) {
    if (!this.paymentsOpen()) {
      throw new BadRequestException("Online booking isn't open yet.");
    }
    const items = this.mergeItems(dto.items);
    if (items.reduce((n, item) => n + item.count, 0) > MAX_TICKETS) {
      throw new BadRequestException(`At most ${MAX_TICKETS} tickets per booking`);
    }
    if (ip) {
      const holds = await this.prisma.booking.count({
        where: {
          holdIp: ip,
          status: { in: [...HOLD_STATUSES] },
          expiresAt: { gt: new Date() },
        },
      });
      if (holds >= MAX_HOLDS_PER_IP) {
        throw new ConflictException(
          'Too many unpaid bookings from this network. Finish or wait for a hold to expire.',
        );
      }
    }

    const token = randomBytes(32).toString('base64url');
    const created = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM event_slots WHERE id = ${dto.slotId}::uuid FOR UPDATE`;
      const slot = await tx.eventSlot.findUnique({
        where: { id: dto.slotId },
        include: { event: { include: { ticketTypes: true } } },
      });
      if (
        !slot ||
        slot.event.status !== 'PUBLISHED' ||
        !isLive(slot.event.goesLiveAt) ||
        slot.startsAt.getTime() <= Date.now()
      ) {
        throw new BadRequestException('This date can no longer be booked.');
      }
      const settings = parseSettings(slot.event.settings);
      if (
        settings.access === 'password' &&
        !samePass(pass, passFor(settings.password))
      ) {
        throw new BadRequestException('Enter the event password first.');
      }
      if (settings.promos.some((p) => p.limit !== null)) {
        await tx.$queryRaw`SELECT id FROM events WHERE id = ${slot.eventId}::uuid FOR UPDATE`;
      }
      const now = indiaNow();
      const promoCode = dto.code?.trim() ?? '';
      const promo = promoCode
        ? settings.promos.find(
            (p) =>
              p.kind === 'code' &&
              p.name.toUpperCase() === promoCode.toUpperCase(),
          )
        : undefined;
      const left = await this.promosLeft(slot.eventId, settings.promos, tx);
      if (
        promoCode &&
        (!promo || saleState(promo, now) !== 'live' || left[promo.id] === 0)
      ) {
        throw new BadRequestException(
          "This code can't be used any more. Remove it and try again.",
        );
      }

      const types = new Map(slot.event.ticketTypes.map((row) => [row.id, row]));
      const lines = items.map((item) => {
        const type = types.get(item.ticketTypeId);
        if (!type) {
          throw new BadRequestException('One of these tickets is no longer on sale.');
        }
        const rules = parseRules(type.rules);
        if (saleState(rules, now) !== 'live' || (rules.hidden && !promo?.reveal)) {
          throw new BadRequestException('One of these tickets is no longer on sale.');
        }
        if (item.count < rules.min || item.count > rules.max) {
          throw new BadRequestException(
            `${type.name}: choose from ${rules.min} to ${rules.max}.`,
          );
        }
        return { type, count: item.count, amount: item.amount, rules };
      });

      const chosen: Chosen[] = dto.extras ?? [];
      if (new Set(chosen.map((c) => c.id)).size !== chosen.length) {
        throw new BadRequestException('Please check your add-ons and try again.');
      }
      const keys = lines.map((line) => line.rules.key);
      for (const extra of chosen) {
        const addon = settings.addons.find((a) => a.id === extra.id);
        const donation = settings.donations.find((d) => d.id === extra.id);
        const offer = addon ?? donation;
        if (
          !offer ||
          saleState(offer, now) !== 'live' ||
          (addon?.needs && !keys.includes(addon.needs))
        ) {
          throw new BadRequestException('One of these add-ons is no longer available.');
        }
        if (addon && (extra.count < addon.min || extra.count > addon.max)) {
          throw new BadRequestException(
            `${addon.name}: choose from ${addon.min} to ${addon.max}.`,
          );
        }
      }

      const answers = readAnswers(
        asked(
          settings,
          lines.map((line) => ({ key: line.rules.key, count: line.count })),
          'before',
        ),
        dto.answers ?? [],
      );
      if (typeof answers === 'string') {
        throw new BadRequestException(answers);
      }

      const sums = priceCart(
        lines.map((line) => ({
          id: line.type.id,
          price: line.type.priceMinor,
          count: line.count,
          amount: line.amount,
          admits: line.type.admits,
          rules: line.rules,
        })),
        chosen,
        settings,
        promoCode,
        now,
        left,
      );
      if (sums.total > 0 && sums.total < 100) {
        throw new BadRequestException(
          'The smallest payment is ₹1. Please add a little more.',
        );
      }
      if (
        !(await this.fits(
          tx,
          slot.id,
          slot.capacity,
          lines.map((line) => ({ type: line.type, count: line.count })),
          sums.extras,
          slot.event.ticketTypes,
          settings,
        ))
      ) {
        throw new ConflictException(
          "Sorry, there aren't enough tickets left. Please choose fewer, or another date.",
        );
      }
      const promos = [...new Set(sums.lines.map((line) => line.promo).filter(Boolean))].map(
        (id) => ({
          id,
          tickets: lines.reduce(
            (n, line, i) => n + (sums.lines[i].promo === id ? line.count : 0),
            0,
          ),
        }),
      );
      return tx.booking.create({
        data: {
          eventId: slot.eventId,
          slotId: slot.id,
          status: 'RESERVED',
          currency: 'INR',
          subtotalMinor: sums.total - sums.fee,
          discountMinor: sums.discount,
          feeMinor: sums.fee,
          totalMinor: sums.total,
          extras: sums.extras as Prisma.InputJsonValue,
          promos: promos as Prisma.InputJsonValue,
          answers: answers as Prisma.InputJsonValue,
          idempotencyKey: `guest:${hashToken(token)}`,
          code: bookingCode(),
          tokenHash: hashToken(token),
          buyerName: dto.buyer.name.trim(),
          buyerEmail: dto.buyer.email.trim().toLowerCase(),
          buyerPhone: dto.buyer.phone.trim(),
          buyerAddress: dto.buyer.address.trim(),
          buyerCity: dto.buyer.city.trim(),
          buyerState: dto.buyer.state.trim(),
          buyerPostal: dto.buyer.postal.trim(),
          holdIp: ip,
          expiresAt: new Date(Date.now() + settings.minutes * 60_000),
          items: {
            create: lines.map((line, i) => ({
              ticketTypeId: line.type.id,
              quantity: line.count,
              admits: line.type.admits,
              name: line.type.name,
              unitPriceMinor: sums.lines[i].price,
              discountMinor: sums.lines[i].discount,
              totalMinor: sums.lines[i].price * line.count - sums.lines[i].discount,
            })),
          },
        },
      });
    });

    if (created.totalMinor === 0) {
      await this.payments.confirmGuestFree(created.id);
      return { token, code: created.code, total: 0, checkout: null };
    }
    try {
      const checkout = await this.payments.createGuestOrder(created.id);
      return { token, code: created.code, total: created.totalMinor, checkout };
    } catch (error) {
      await this.prisma.booking.update({
        where: { id: created.id },
        data: { status: 'CANCELLED', cancelledAt: new Date() },
      });
      throw error;
    }
  }

  async getGuestOrder(token: string) {
    const booking = await this.requireGuest(token);
    const holdOpen =
      HOLD_STATUSES.includes(booking.status as (typeof HOLD_STATUSES)[number]) &&
      (!booking.expiresAt || booking.expiresAt.getTime() > Date.now());
    if (holdOpen && booking.totalMinor > 0 && booking.payments.length === 0) {
      await this.payments.createGuestOrder(booking.id);
      return this.toGuestOrder(await this.requireGuest(token));
    }
    return this.toGuestOrder(booking);
  }

  async cancelGuestOrder(token: string) {
    const booking = await this.requireGuest(token);
    if (!HOLD_STATUSES.includes(booking.status as (typeof HOLD_STATUSES)[number])) {
      return this.toGuestOrder(booking);
    }
    // Only while still held: a payment confirmed since the read above must not be undone.
    await this.prisma.booking.updateMany({
      where: { id: booking.id, status: { in: [...HOLD_STATUSES] } },
      data: { status: 'CANCELLED', cancelledAt: new Date() },
    });
    return this.getGuestOrder(token);
  }

  async openGuestPayment(token: string) {
    const booking = await this.requireGuest(token);
    if (booking.totalMinor === 0) {
      throw new BadRequestException('This booking has nothing to pay');
    }
    return this.payments.createGuestOrder(booking.id);
  }

  async verifyGuestPayment(
    token: string,
    dto: {
      razorpay_order_id: string;
      razorpay_payment_id: string;
      razorpay_signature: string;
    },
  ) {
    const booking = await this.requireGuest(token);
    await this.payments.verifyGuestCheckout(booking.id, dto);
    return this.getGuestOrder(token);
  }

  async payGuestTest(token: string) {
    if (this.config.get<string>('PAYMENTS_MODE') === 'razorpay') {
      throw new ForbiddenException('Test payments are off');
    }
    if (this.config.get<string>('NODE_ENV') === 'production') {
      throw new ForbiddenException('Test payments are off');
    }
    const booking = await this.requireGuest(token);
    if (booking.totalMinor === 0) {
      return this.getGuestOrder(token);
    }
    await this.payments.captureGuestTest(booking.id);
    return this.getGuestOrder(token);
  }

  async answerQuestions(
    token: string,
    given: { id: string; n: number; value: string }[],
  ) {
    const booking = await this.requireGuest(token);
    if (booking.status !== 'CONFIRMED') {
      throw new BadRequestException('This booking can no longer be changed.');
    }
    const starts = booking.slot?.startsAt ?? booking.event.startsAt;
    if (starts.getTime() <= Date.now()) {
      throw new BadRequestException('This booking can no longer be changed.');
    }
    const settings = parseSettings(booking.event.settings);
    const types = booking.items.map((item) => ({
      key: parseRules(
        booking.event.ticketTypes.find((type) => type.id === item.ticketTypeId)?.rules,
      ).key,
      count: item.quantity,
    }));
    const after = asked(settings, types, 'after');
    const stored = this.asAnswers(booking.answers);
    const mine = (answer: Answer) => after.some((row) => row.q.id === answer.id);
    if (!settings.canEdit && stored.some(mine)) {
      throw new BadRequestException('These answers were already sent.');
    }
    const answers = readAnswers(after, given);
    if (typeof answers === 'string') {
      throw new BadRequestException(answers);
    }
    await this.prisma.booking.update({
      where: { id: booking.id },
      data: {
        answers: [...stored.filter((answer) => !mine(answer)), ...answers] as Prisma.InputJsonValue,
      },
    });
    return this.getGuestOrder(token);
  }

  staffRole(user: AuthUser): 'admin' | 'organizer' | 'gate' {
    if (user.roles.includes('ADMIN') || user.roles.includes('SUPER_ADMIN')) {
      return 'admin';
    }
    if (
      user.roles.includes('ORGANIZER') ||
      user.roles.includes('ORGANIZER_STAFF')
    ) {
      return 'organizer';
    }
    if (user.roles.includes('GATE_STAFF')) {
      return 'gate';
    }
    throw new ForbiddenException('Staff only');
  }

  requireOrganizer(user: AuthUser) {
    if (this.staffRole(user) === 'gate') {
      throw new ForbiddenException('Gate staff cannot manage events');
    }
  }

  requireGate(user: AuthUser) {
    this.staffRole(user);
  }

  requireAdmin(user: AuthUser) {
    if (this.staffRole(user) !== 'admin') {
      throw new ForbiddenException('Admin only');
    }
  }

  async organizerIdFor(user: AuthUser): Promise<string> {
    if (user.organizerIds[0]) {
      return user.organizerIds[0];
    }
    if (this.staffRole(user) !== 'admin') {
      throw new ForbiddenException('This account is not linked to an organizer');
    }
    const organizer = await this.prisma.organizer.findFirst({
      where: { status: 'ACTIVE' },
      orderBy: { createdAt: 'asc' },
    });
    if (!organizer) {
      throw new NotFoundException('No organizer is configured');
    }
    return organizer.id;
  }

  private uiStatus(status: string): 'draft' | 'published' | 'cancelled' {
    if (status === 'PUBLISHED') return 'published';
    if (status === 'CANCELLED') return 'cancelled';
    return 'draft';
  }

  async listManaged(user: AuthUser) {
    this.requireOrganizer(user);
    const organizerId = await this.organizerIdFor(user);
    const events = await this.prisma.event.findMany({
      where: { organizerId },
      include: { slots: true, bookings: { include: { items: true } } },
      orderBy: { createdAt: 'desc' },
    });
    return events.map((event) => {
      const future = event.slots
        .filter((slot) => slot.startsAt.getTime() > Date.now())
        .sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime());
      const paid = event.bookings.filter((row) => row.status === 'CONFIRMED');
      const settings = parseSettings(event.settings);
      return {
        id: event.slug,
        title: event.title,
        status: this.uiStatus(event.status),
        nextDate: future[0]?.startsAt ?? null,
        goesLiveAt:
          event.goesLiveAt && event.goesLiveAt.getTime() > Date.now()
            ? event.goesLiveAt
            : null,
        organizer: settings.organizer,
        capacity: event.slots.reduce((n, slot) => n + slot.capacity, 0),
        sold: paid.reduce(
          (n, row) =>
            n + row.items.reduce((p, item) => p + item.quantity * item.admits, 0),
          0,
        ),
        revenue: paid.reduce((n, row) => n + row.totalMinor - row.feeMinor, 0),
        refundsDue: event.bookings.filter((row) => row.status === 'REFUND_DUE').length,
      };
    });
  }

  async getManaged(user: AuthUser, slug: string) {
    this.requireOrganizer(user);
    const event = await this.requireManagedEvent(user, slug);
    const slots = [];
    for (const slot of event.slots.sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime())) {
      const usage = await this.slotUsage(slot.id);
      const arrived = await this.prisma.ticket.count({
        where: {
          booking: { slotId: slot.id, status: 'CONFIRMED' },
          checkedInAt: { not: null },
        },
      });
      slots.push({
        id: slot.id,
        startsAt: slot.startsAt,
        capacity: slot.capacity,
        sold: usage.peoplePaid,
        arrived,
        held: usage.peopleHeld,
        revenue: usage.revenue,
      });
    }
    const ticketTypes = [];
    for (const type of event.ticketTypes) {
      const sold = await this.prisma.bookingItem.aggregate({
        where: { ticketTypeId: type.id, booking: { status: 'CONFIRMED' } },
        _sum: { quantity: true, totalMinor: true },
      });
      ticketTypes.push({
        id: type.id,
        name: type.name,
        description: type.description ?? '',
        price: type.priceMinor,
        admits: type.admits,
        quantity: type.quantity,
        rules: parseRules(type.rules),
        sold: sold._sum.quantity ?? 0,
        revenue: sold._sum.totalMinor ?? 0,
      });
    }
    return {
      id: event.slug,
      title: event.title,
      status: this.uiStatus(event.status),
      category: event.category.name,
      venue: event.venue.name,
      duration: event.duration,
      description: event.summary ?? '',
      about: event.about,
      imageId: event.imageId,
      imageAlt: event.imageAlt,
      goesLiveAt: event.goesLiveAt,
      settings: parseSettings(event.settings),
      slots,
      ticketTypes,
    };
  }

  async saveEvent(
    user: AuthUser,
    slug: string | undefined,
    dto: ManageEventDto,
    photo?: { bytes: Uint8Array },
  ) {
    this.requireOrganizer(user);
    const organizerId = await this.organizerIdFor(user);
    const category = await this.ensureCategory(dto.category);
    const venue = await this.ensureVenue(organizerId, dto.venue);
    let imageId: string | undefined;
    if (photo) {
      imageId = await this.savePhoto(photo.bytes);
    }
    if (slug) {
      const event = await this.requireManagedEvent(user, slug);
      const oldImage = event.imageId;
      await this.prisma.event.update({
        where: { id: event.id },
        data: {
          title: dto.title.trim(),
          summary: dto.description.trim(),
          description: dto.about.trim(),
          about: dto.about.trim(),
          duration: dto.duration?.trim() || null,
          imageAlt: dto.imageAlt.trim(),
          categoryId: category.id,
          venueId: venue.id,
          ...(imageId ? { imageId } : {}),
        },
      });
      if (imageId && oldImage) {
        await this.prisma.eventImage.delete({ where: { id: oldImage } }).catch(() => undefined);
      }
      await this.audit(user.id, 'event.update', event.id);
      return event.slug;
    }
    const nextSlug = await this.freeSlug(dto.title);
    const now = new Date();
    const starts = new Date(now.getTime() + 7 * 86_400_000);
    const event = await this.prisma.event.create({
      data: {
        organizerId,
        venueId: venue.id,
        categoryId: category.id,
        title: dto.title.trim(),
        slug: nextSlug,
        summary: dto.description.trim(),
        description: dto.about.trim(),
        about: dto.about.trim(),
        duration: dto.duration?.trim() || null,
        imageAlt: dto.imageAlt.trim(),
        imageId,
        status: 'DRAFT',
        startsAt: starts,
        endsAt: new Date(starts.getTime() + 3 * 3_600_000),
        salesStartAt: now,
        salesEndAt: starts,
      },
    });
    await this.audit(user.id, 'event.create', event.id);
    return event.slug;
  }

  /** Changes only what guests are asked, so nothing set elsewhere is overwritten. */
  async saveForm(user: AuthUser, slug: string, dto: ManageFormDto) {
    this.requireOrganizer(user);
    const event = await this.requireManagedEvent(user, slug);
    if (event.status === 'CANCELLED') {
      throw new BadRequestException("This event was cancelled, so its order form can't change.");
    }
    const { questions, each, canEdit, minutes, formNote } = parseSettings(dto);
    if (new Set(questions.map((q) => q.id)).size < questions.length) {
      throw new BadRequestException('The same question is there twice.');
    }
    const short = questions.find((q) => (q.kind === 'one' || q.kind === 'many') && q.choices.length < 2);
    if (short) {
      throw new BadRequestException(`Add at least two choices: ${short.text}`);
    }
    const form = JSON.stringify({ questions, each, canEdit, minutes, formNote });
    await this.prisma.$transaction([
      this.prisma.$executeRaw`UPDATE events SET settings = settings || ${form}::jsonb, updated_at = now() WHERE id = ${event.id}::uuid`,
      // Questions point at tickets by key. A ticket without one gets its own id, which is what the page sends.
      this.prisma.$executeRaw`UPDATE ticket_types SET rules = rules || jsonb_build_object('key', id::text) WHERE event_id = ${event.id}::uuid AND COALESCE(rules->>'key', '') = ''`,
    ]);
    await this.audit(user.id, 'event.form', event.id);
  }

  async saveBuiltEvent(
    user: AuthUser,
    input: unknown,
    photo?: { bytes: Uint8Array },
  ) {
    this.requireOrganizer(user);
    const organizerId = await this.organizerIdFor(user);
    const built = this.readBuilt(input);
    const slots = [...new Set(built.startsAt)]
      .filter((at) => this.parseIst(at).getTime() > Date.now())
      .map((startsAt) => ({ startsAt: this.parseIst(startsAt), capacity: built.capacity }));
    if (!slots.length) {
      throw new BadRequestException('Add a date still to come.');
    }
    if (!built.tickets.length) {
      throw new BadRequestException('Add a ticket.');
    }
    const existing = built.id
      ? await this.requireManagedEvent(user, built.id)
      : null;
    const lists = existing ? [] : built.lists;
    if (existing?.status === 'CANCELLED') {
      throw new BadRequestException(
        "This event was cancelled, so it can't go back on sale. Start a new event.",
      );
    }
    const settings = parseSettings(built.settings);
    const typed = settings.password.trim();
    settings.password = '';
    if (settings.access === 'password') {
      const was = existing ? parseSettings(existing.settings).password : '';
      if (!typed && !was) {
        throw new BadRequestException('Enter a password for this event.');
      }
      settings.password =
        was && typed && (await this.passwords.verify(typed, was))
          ? was
          : typed
            ? await this.passwords.hash(typed)
            : was;
    }
    const category = await this.ensureCategory(built.event.category);
    const venue = await this.ensureVenue(organizerId, built.event.venue);
    let imageId = existing?.imageId ?? undefined;
    if (photo) {
      imageId = await this.savePhoto(photo.bytes);
    }
    if (!existing && !imageId) {
      throw new BadRequestException('Add a cover photo.');
    }
    const slug = existing?.slug ?? (await this.freeSlug(built.event.title, settings.access !== 'public'));
    const goesLiveAt = built.liveAt ? this.parseIst(built.liveAt) : null;
    const first = [...slots].sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime())[0];
    const tickets = await this.prisma.$transaction(async (tx) => {
      if (existing) {
        await tx.$queryRaw`SELECT id FROM event_slots WHERE event_id = ${existing.id}::uuid ORDER BY id FOR UPDATE`;
      }
      const event = existing
        ? await tx.event.update({
            where: { id: existing.id },
            data: {
              title: built.event.title,
              summary: built.event.description,
              description: built.event.about,
              about: built.event.about,
              duration: built.event.duration || null,
              imageAlt: built.event.imageAlt,
              categoryId: category.id,
              venueId: venue.id,
              imageId,
              settings: { ...settings } as Prisma.InputJsonValue,
              goesLiveAt,
              status: 'PUBLISHED',
              publishedAt: existing.publishedAt ?? new Date(),
              startsAt: first.startsAt,
              endsAt: new Date(first.startsAt.getTime() + 3 * 3_600_000),
              salesStartAt: new Date(),
              salesEndAt: first.startsAt,
            },
          })
        : await tx.event.create({
            data: {
              organizerId,
              venueId: venue.id,
              categoryId: category.id,
              title: built.event.title,
              slug,
              summary: built.event.description,
              description: built.event.about,
              about: built.event.about,
              duration: built.event.duration || null,
              imageAlt: built.event.imageAlt,
              imageId,
              settings: { ...settings } as Prisma.InputJsonValue,
              goesLiveAt,
              status: 'PUBLISHED',
              publishedAt: new Date(),
              startsAt: first.startsAt,
              endsAt: new Date(first.startsAt.getTime() + 3 * 3_600_000),
              salesStartAt: new Date(),
              salesEndAt: first.startsAt,
            },
          });
      const keepStarts = slots.map((slot) => slot.startsAt);
      const future = await tx.eventSlot.findMany({
        where: { eventId: event.id, startsAt: { gt: new Date() } },
      });
      for (const slot of future) {
        if (keepStarts.some((at) => at.getTime() === slot.startsAt.getTime())) {
          continue;
        }
        const bookings = await tx.booking.count({ where: { slotId: slot.id } });
        if (bookings > 0) {
          throw new ConflictException(
            'A date or start time you changed has bookings, so it has to stay. Put it back as it was, then send the changes.',
          );
        }
        await tx.eventSlot.delete({ where: { id: slot.id } });
      }
      for (const slot of slots) {
        await tx.eventSlot.upsert({
          where: {
            eventId_startsAt: { eventId: event.id, startsAt: slot.startsAt },
          },
          update: { capacity: slot.capacity },
          create: { eventId: event.id, startsAt: slot.startsAt, capacity: slot.capacity },
        });
      }
      const liveSlots = await tx.eventSlot.findMany({
        where: { eventId: event.id, startsAt: { gt: new Date() } },
      });
      let most = 0;
      for (const slot of liveSlots) {
        const usage = await this.slotUsage(slot.id, tx);
        most = Math.max(most, usage.peoplePaid + usage.peopleHeld);
      }
      if (most > slots[0].capacity) {
        throw new BadRequestException(
          `${most} places are already booked or being paid for on one date, so there can't be fewer than that.`,
        );
      }
      const before = await tx.ticketType.findMany({ where: { eventId: event.id } });
      const keep = built.tickets.map(
        (ticket) =>
          before.find((row) => row.id === ticket.id)?.id ??
          before.find(
            (row) =>
              row.name === ticket.input.name &&
              !built.tickets.some((other) => other.id === row.id),
          )?.id ??
          null,
      );
      for (const type of before) {
        if (keep.includes(type.id)) {
          continue;
        }
        const sold = await tx.bookingItem.count({ where: { ticketTypeId: type.id } });
        if (sold > 0) {
          throw new ConflictException(
            'A ticket you removed has bookings, so it has to stay. Put it back as it was, then send the changes.',
          );
        }
        await tx.ticketInventory.deleteMany({ where: { ticketTypeId: type.id } });
        await tx.ticketType.delete({ where: { id: type.id } });
      }
      const ids: string[] = [];
      for (const [position, ticket] of built.tickets.entries()) {
        this.assertPrice(ticket.input.price);
        const was = keep[position];
        const data = {
          name: ticket.input.name,
          description: ticket.input.description,
          priceMinor: ticket.input.price,
          admits: ticket.input.admits,
          quantity: ticket.input.quantity,
          sortOrder: position,
          rules: ticket.rules as Prisma.InputJsonValue,
        };
        const saved = was
          ? await tx.ticketType.update({ where: { id: was }, data })
          : await tx.ticketType.create({ data: { ...data, eventId: event.id } });
        await tx.ticketInventory.upsert({
          where: { ticketTypeId: saved.id },
          update: { totalQuantity: ticket.input.quantity ?? 100_000 },
          create: {
            ticketTypeId: saved.id,
            totalQuantity: ticket.input.quantity ?? 100_000,
          },
        });
        ids.push(saved.id);
      }
      if (!existing) {
        await this.writeFirstLists(tx, event.id, lists);
      }
      return ids;
    });
    if (photo && existing?.imageId && imageId !== existing.imageId) {
      await this.prisma.eventImage.delete({ where: { id: existing.imageId } }).catch(() => undefined);
    }
    await this.audit(user.id, existing ? 'event.update' : 'event.create', slug);
    return { id: slug, tickets };
  }

  async publish(user: AuthUser, slug: string) {
    this.requireOrganizer(user);
    const event = await this.requireManagedEvent(user, slug);
    if (event.status !== 'DRAFT' && event.status !== 'UNPUBLISHED') {
      throw new BadRequestException('Only draft events can be published');
    }
    const missing = [
      !event.imageId && 'a photo',
      !event.slots.some((slot) => slot.startsAt.getTime() > Date.now()) &&
        'a date still to come',
      event.ticketTypes.length === 0 && 'a ticket type',
    ].filter(Boolean);
    if (missing.length) {
      throw new BadRequestException(`Before publishing, add ${missing.join(' and ')}.`);
    }
    const first = [...event.slots].sort(
      (a, b) => a.startsAt.getTime() - b.startsAt.getTime(),
    )[0];
    await this.prisma.event.update({
      where: { id: event.id },
      data: {
        status: 'PUBLISHED',
        publishedAt: new Date(),
        startsAt: first.startsAt,
        endsAt: new Date(first.startsAt.getTime() + 3 * 3_600_000),
        salesEndAt: first.startsAt,
      },
    });
    await this.audit(user.id, 'event.publish', event.id);
  }

  async unpublish(user: AuthUser, slug: string) {
    this.requireOrganizer(user);
    const event = await this.requireManagedEvent(user, slug);
    if (event.status !== 'PUBLISHED') {
      throw new BadRequestException('Only published events can be taken off sale');
    }
    await this.prisma.event.update({
      where: { id: event.id },
      data: { status: 'UNPUBLISHED' },
    });
    await this.audit(user.id, 'event.unpublish', event.id);
  }

  async cancelEvent(user: AuthUser, slug: string) {
    this.requireOrganizer(user);
    const event = await this.requireManagedEvent(user, slug);
    const cancelled = await this.prisma.$transaction(async (tx) => {
      await tx.event.update({
        where: { id: event.id },
        data: { status: 'CANCELLED' },
      });
      const paid = await tx.booking.updateManyAndReturn({
        where: { eventId: event.id, status: 'CONFIRMED', totalMinor: { gt: 0 } },
        data: { status: 'REFUND_DUE' },
      });
      const free = await tx.booking.updateManyAndReturn({
        where: { eventId: event.id, status: 'CONFIRMED', totalMinor: 0 },
        data: { status: 'CANCELLED', cancelledAt: new Date() },
      });
      await tx.ticket.updateMany({
        where: { eventId: event.id, status: { in: ['VALID', 'CHECKED_IN'] } },
        data: { status: 'CANCELLED' },
      });
      return [...paid, ...free];
    });
    await Promise.all(cancelled.map((booking) => this.tell(booking, 'booking.cancelled', { wholeEvent: true })));
    await this.audit(user.id, 'event.cancel', event.id);
  }

  async addSlot(user: AuthUser, slug: string, dto: ManageSlotDto) {
    this.requireOrganizer(user);
    const event = await this.requireManagedEvent(user, slug);
    const startsAt = this.parseIst(dto.startsAt);
    if (startsAt.getTime() <= Date.now()) {
      throw new BadRequestException('Choose a date and time still to come');
    }
    await this.prisma.eventSlot.create({
      data: { eventId: event.id, startsAt, capacity: dto.capacity },
    });
    await this.audit(user.id, 'slot.add', event.id);
  }

  async setCapacity(user: AuthUser, slotId: string, capacity: number) {
    this.requireOrganizer(user);
    const slot = await this.prisma.eventSlot.findFirst({
      where: { id: slotId, event: { organizerId: await this.organizerIdFor(user) } },
    });
    if (!slot) {
      throw new NotFoundException('Date not found');
    }
    const usage = await this.slotUsage(slotId);
    if (capacity < usage.peoplePaid + usage.peopleHeld) {
      throw new BadRequestException(
        `${usage.peoplePaid + usage.peopleHeld} places are already booked or being paid for, so capacity can't go below that.`,
      );
    }
    await this.prisma.eventSlot.update({
      where: { id: slotId },
      data: { capacity },
    });
  }

  async deleteSlot(user: AuthUser, slotId: string) {
    this.requireOrganizer(user);
    const organizerId = await this.organizerIdFor(user);
    await this.prisma.$transaction(async (tx) => {
      const slot = await tx.eventSlot.findFirst({
        where: { id: slotId, event: { organizerId } },
        include: { event: true },
      });
      if (!slot) {
        throw new NotFoundException('Date not found');
      }
      const bookings = await tx.booking.count({ where: { slotId } });
      if (bookings > 0) {
        throw new ConflictException("This has bookings, so it can't be deleted.");
      }
      await tx.eventSlot.delete({ where: { id: slotId } });
      const remaining = await tx.eventSlot.count({
        where: { eventId: slot.eventId },
      });
      if (slot.event.status === 'PUBLISHED' && remaining === 0) {
        throw new BadRequestException(
          'A published event needs at least one. Add another first, or take the event off sale.',
        );
      }
    });
  }

  async addTicket(user: AuthUser, slug: string, dto: ManageTicketDto) {
    this.requireOrganizer(user);
    this.assertPrice(dto.price);
    const event = await this.requireManagedEvent(user, slug);
    const type = await this.prisma.ticketType.create({
      data: {
        eventId: event.id,
        name: dto.name.trim(),
        description: dto.description?.trim() ?? '',
        priceMinor: dto.price,
        admits: dto.admits,
        quantity: dto.quantity ?? null,
        sortOrder: event.ticketTypes.length,
        rules: parseRules(dto.rules) as Prisma.InputJsonValue,
      },
    });
    await this.prisma.ticketInventory.create({
      data: {
        ticketTypeId: type.id,
        totalQuantity: dto.quantity ?? 100_000,
      },
    });
  }

  async updateTicket(user: AuthUser, ticketTypeId: string, dto: ManageTicketDto) {
    this.requireOrganizer(user);
    this.assertPrice(dto.price);
    const type = await this.prisma.ticketType.findFirst({
      where: { id: ticketTypeId, event: { organizerId: await this.organizerIdFor(user) } },
    });
    if (!type) {
      throw new NotFoundException('Ticket type not found');
    }
    const inventory = await this.prisma.ticketInventory.findUnique({
      where: { ticketTypeId },
    });
    const total = dto.quantity ?? 100_000;
    if (
      inventory &&
      total < inventory.reservedQuantity + inventory.soldQuantity
    ) {
      throw new ConflictException(
        'Quantity cannot be below tickets already sold or held.',
      );
    }
    await this.prisma.ticketType.update({
      where: { id: ticketTypeId },
      data: {
        name: dto.name.trim(),
        description: dto.description?.trim() ?? '',
        priceMinor: dto.price,
        admits: dto.admits,
        quantity: dto.quantity ?? null,
        // Questions and discounts point at the key, so it stays as it was.
        ...(dto.rules
          ? { rules: { ...parseRules(dto.rules), key: parseRules(type.rules).key || parseRules(dto.rules).key } as Prisma.InputJsonValue }
          : {}),
      },
    });
    if (inventory) {
      await this.prisma.ticketInventory.update({
        where: { ticketTypeId },
        data: { totalQuantity: total },
      });
    }
  }

  async deleteTicket(user: AuthUser, ticketTypeId: string) {
    this.requireOrganizer(user);
    const type = await this.prisma.ticketType.findFirst({
      where: { id: ticketTypeId, event: { organizerId: await this.organizerIdFor(user) } },
    });
    if (!type) {
      throw new NotFoundException('Ticket type not found');
    }
    const sold = await this.prisma.bookingItem.count({
      where: { ticketTypeId },
    });
    if (sold > 0) {
      throw new ConflictException("This has bookings, so it can't be deleted.");
    }
    await this.prisma.ticketInventory.deleteMany({ where: { ticketTypeId } });
    await this.prisma.ticketType.delete({ where: { id: ticketTypeId } });
  }

  /** `cancelled` adds the bookings the team cancelled with nothing to refund. They count for nothing, so only their own list asks. */
  async listBookings(user: AuthUser, slug: string, search = '', cancelled = false) {
    this.requireOrganizer(user);
    const event = await this.requireManagedEvent(user, slug);
    const q = search.trim().toLowerCase();
    const rows = await this.bookingRows({ eventId: event.id }, cancelled);
    return rows.filter((row) =>
      [row.code, row.name, row.email, row.phone].join(' ').toLowerCase().includes(q),
    );
  }

  /** Every booking of every event this person runs, newest first. */
  // ponytail: all rows at once, as for one event. Group and page in SQL if an organizer passes tens of thousands.
  async listAllBookings(user: AuthUser) {
    this.requireOrganizer(user);
    return this.bookingRows({ event: { organizerId: await this.organizerIdFor(user) } });
  }

  async customerNote(user: AuthUser, bookingId: string) {
    const key = await this.customerKey(user, bookingId);
    const saved = await this.prisma.customerNote.findUnique({ where: { organizerId_customer: key } });
    return { note: saved?.note ?? '' };
  }

  async saveCustomerNote(user: AuthUser, bookingId: string, text: string) {
    const key = await this.customerKey(user, bookingId);
    const note = text.trim();
    if (note) {
      await this.prisma.customerNote.upsert({
        where: { organizerId_customer: key },
        create: { ...key, note },
        update: { note },
      });
    } else {
      await this.prisma.customerNote.deleteMany({ where: key });
    }
    await this.audit(user.id, 'customer.note', bookingId);
  }

  /** Who a booking belongs to: the same rule as `guestBook` in the organizer app. */
  private async customerKey(user: AuthUser, bookingId: string) {
    this.requireOrganizer(user);
    const organizerId = await this.organizerIdFor(user);
    const booking = await this.prisma.booking.findFirst({
      where: { id: bookingId, event: { organizerId } },
      select: { id: true, buyerEmail: true, buyerPhone: true },
    });
    if (!booking) {
      throw new NotFoundException('Customer not found');
    }
    return { organizerId, customer: booking.buyerEmail?.toLowerCase() || booking.buyerPhone || booking.id };
  }

  private async bookingRows(where: Prisma.BookingWhereInput, cancelled = false) {
    const sold = { status: { in: ['CONFIRMED', 'REFUND_DUE', 'REFUNDED'] } } satisfies Prisma.BookingWhereInput;
    const rows = await this.prisma.booking.findMany({
      where: cancelled ? { ...where, OR: [sold, { status: 'CANCELLED', confirmedAt: { not: null } }] } : { ...where, ...sold }, // others never paid
      include: {
        event: { select: { slug: true, title: true, startsAt: true } },
        items: true,
        slot: true,
        tickets: true,
        payments: { orderBy: { createdAt: 'desc' }, take: 1 },
      },
      orderBy: { confirmedAt: 'desc' },
    });
    // The newest tickets email of each booking. A send takes seconds, and its retries under a minute.
    const mails = await this.prisma.$queryRaw<{ id: string; unsent: boolean }[]>`
      SELECT DISTINCT ON (payload->>'bookingId') payload->>'bookingId' AS id,
        status <> 'SENT' AND created_at < now() - interval '2 minutes' AS unsent
      FROM notifications
      WHERE type = 'tickets.delivered' AND payload->>'bookingId' = ANY(${rows.map((row) => row.id)})
      ORDER BY payload->>'bookingId', created_at DESC
    `;
    const stops = await this.prisma.auditLog.findMany({
      where: {
        resourceType: 'store',
        resourceId: { in: rows.filter((row) => row.status !== 'CONFIRMED').map((row) => row.id) },
        action: { in: ['booking.cancel', 'booking.mistake'] },
      },
      include: { actor: { select: { firstName: true, lastName: true } } },
    });
    const stopped = new Map(
      stops.map((row) => [
        row.resourceId,
        {
          by: row.actor ? `${row.actor.firstName} ${row.actor.lastName}`.trim() : '',
          why: (row.metadata as { reason?: string } | null)?.reason ?? '',
        },
      ]),
    );
    const unsent = new Set(mails.filter((mail) => mail.unsent).map((mail) => mail.id));
    return rows.map((row) => ({
      event: row.event.title,
      eventId: row.event.slug,
      id: row.id,
      code: row.code ?? '',
      status:
        row.status === 'CONFIRMED'
          ? 'paid'
          : row.status === 'REFUND_DUE'
            ? 'refund_due'
            : row.status === 'CANCELLED'
              ? 'cancelled'
              : 'refunded',
      stopped: stopped.get(row.id),
      name: row.buyerName ?? '',
      email: row.buyerEmail ?? '',
      phone: row.buyerPhone ?? '',
      address: row.buyerAddress ?? '',
      city: row.buyerCity ?? '',
      state: row.buyerState ?? '',
      postal: row.buyerPostal ?? '',
      total: row.totalMinor,
      people: row.items.reduce((n, item) => n + item.quantity * item.admits, 0),
      arrived: row.tickets.filter((ticket) => ticket.checkedInAt).length,
      startsAt: row.slot?.startsAt ?? row.event.startsAt,
      paidAt: row.confirmedAt,
      ticketsUnsent: row.status === 'CONFIRMED' && unsent.has(row.id),
      tickets: row.items
        .map((item) => `${item.name || 'Ticket'} × ${item.quantity}`)
        .join(', '),
      paymentId: row.payments[0]?.providerPaymentId ?? '',
      paidBy: this.paidBy(row.totalMinor, row.payments[0]),
      extras: this.asExtras(row.extras),
      answers: this.asAnswers(row.answers),
      discount: row.items.reduce((n, item) => n + item.discountMinor, 0),
      fee: row.feeMinor,
    }));
  }

  async bookingsCsv(user: AuthUser, slug: string) {
    const rows = await this.listBookings(user, slug);
    const cell = (value: string | number) => {
      const text = String(value);
      const safe =
        typeof value === 'string' && /^[=+\-@\t\r]/.test(text)
          ? `'${text}`
          : text;
      return `"${safe.replaceAll('"', '""')}"`;
    };
    const table = [
      [
        'Reference',
        'Status',
        'Name',
        'Email',
        'Phone',
        'Date',
        'Tickets',
        'People',
        'Arrived',
        'Total (INR)',
        'Paid at',
        'Add-ons and donations',
        'Discount (INR)',
        'Payment fee (INR)',
        'Answers',
      ],
      ...rows.map((row) => [
        row.code ?? '',
        row.status,
        row.name ?? '',
        row.email ?? '',
        row.phone ?? '',
        row.startsAt.toISOString(),
        row.tickets,
        row.people,
        row.arrived,
        row.total / 100,
        row.paidAt?.toISOString() ?? '',
        row.extras.map((item) => `${item.name} x ${item.count}`).join(', '),
        row.discount / 100,
        row.fee / 100,
        row.answers.map((answer) => `${answer.question}: ${answer.value}`).join('; '),
      ]),
    ];
    return `\uFEFF${table.map((line) => line.map(cell).join(',')).join('\r\n')}`;
  }

  /** Emails the customer. What was done to the booking stands even if this can't be queued. */
  private async tell(
    booking: { id: string; userId: string | null; buyerEmail: string | null },
    type: 'booking.cancelled' | 'refund.updated',
    payload: Record<string, unknown>,
  ) {
    try {
      await this.notifications.enqueueBooking(booking, { type, dedupeKey: `${type}:${booking.id}`, payload });
    } catch (error) {
      this.logger.error({ bookingId: booking.id, type, reason: error instanceof Error ? error.message : 'not queued' });
    }
  }

  /** `mistake`: staff added it, but no money came in. It closes without a refund to send. */
  async cancelPaidBooking(user: AuthUser, bookingId: string, { mistake = false, reason = '' }: ManageCancelDto = {}) {
    this.requireOrganizer(user);
    const booking = await this.prisma.booking.findFirst({
      where: { id: bookingId, event: { organizerId: await this.organizerIdFor(user) } },
      include: { payments: { where: { status: { in: ['CAPTURED', 'PARTIALLY_REFUNDED'] } }, select: { provider: true } } },
    });
    if (!booking || booking.status !== 'CONFIRMED') {
      throw new NotFoundException('That no longer exists, or has changed. Please refresh the page.');
    }
    if (mistake && booking.payments.some((payment) => payment.provider !== 'OFFLINE')) {
      throw new BadRequestException('This guest paid online, so their money has to go back to them.');
    }
    await this.prisma.$transaction([
      this.prisma.booking.update({
        where: { id: bookingId },
        data:
          booking.totalMinor === 0 || mistake
            ? { status: 'CANCELLED', cancelledAt: new Date() }
            : { status: 'REFUND_DUE' },
      }),
      this.prisma.ticket.updateMany({
        where: { bookingId, status: { in: ['VALID', 'CHECKED_IN'] } },
        data: { status: 'CANCELLED' },
      }),
      // Money that never came in must not count as received.
      ...(mistake
        ? [
            this.prisma.payment.updateMany({
              where: { bookingId, provider: 'OFFLINE', status: 'CAPTURED' },
              data: { status: 'FAILED', failureMessage: 'Added by mistake' },
            }),
          ]
        : []),
    ]);
    await this.tell(booking, 'booking.cancelled', { wholeEvent: false, ...(mistake && { mistake }) });
    await this.audit(user.id, mistake ? 'booking.mistake' : 'booking.cancel', bookingId, reason.trim());
  }

  /** Emails the tickets of one booking again, for a guest who can't find them. */
  async sendTickets(user: AuthUser, bookingId: string) {
    this.requireOrganizer(user);
    const booking = await this.prisma.booking.findFirst({
      where: { id: bookingId, event: { organizerId: await this.organizerIdFor(user) } },
      select: { id: true },
    });
    if (!booking) {
      throw new NotFoundException('That no longer exists, or has changed. Please refresh the page.');
    }
    await this.payments.resendGuestTickets(booking.id);
    await this.audit(user.id, 'booking.tickets', bookingId);
  }

  async markRefunded(user: AuthUser, bookingId: string) {
    this.requireOrganizer(user);
    const booking = await this.prisma.booking.findFirst({
      where: { id: bookingId, event: { organizerId: await this.organizerIdFor(user) } },
      include: { payments: { orderBy: { createdAt: 'desc' }, take: 1, select: { provider: true } } },
    });
    if (!booking || booking.status !== 'REFUND_DUE') {
      throw new NotFoundException('That no longer exists, or has changed. Please refresh the page.');
    }
    await this.prisma.booking.update({
      where: { id: bookingId },
      data: { status: 'REFUNDED' },
    });
    // Razorpay reports refunds itself, and that already emailed them.
    if (!(await this.prisma.refund.count({ where: { bookingId, status: 'PROCESSED' } }))) {
      await this.tell(booking, 'refund.updated', {
        amountMinor: booking.totalMinor,
        direct: booking.payments[0]?.provider === 'OFFLINE',
      });
    }
    await this.audit(user.id, 'booking.refunded', bookingId);
  }

  async listStaff(user: AuthUser) {
    this.requireAdmin(user);
    const organizerId = await this.organizerIdFor(user);
    const members = await this.prisma.organizerMember.findMany({
      where: { organizerId, status: { not: 'REMOVED' } },
      include: { user: { include: { roles: { include: { role: true } } } } },
      orderBy: { createdAt: 'asc' },
    });
    const admins = await this.prisma.user.findMany({
      where: { roles: { some: { role: { name: { in: ['ADMIN', 'SUPER_ADMIN'] } } } } },
      include: { roles: { include: { role: true } } },
    });
    const rows = [
      ...admins.map((person) => ({
        id: person.id,
        name: `${person.firstName} ${person.lastName}`.trim(),
        email: person.email,
        role: 'admin' as const,
        active: person.status === 'ACTIVE',
      })),
      ...members
        .filter((member) => !admins.some((admin) => admin.id === member.userId))
        .map((member) => ({
          id: member.user.id,
          name: `${member.user.firstName} ${member.user.lastName}`.trim(),
          email: member.user.email,
          role: member.role === 'GATE' ? ('gate' as const) : ('organizer' as const),
          active: member.user.status === 'ACTIVE' && member.status === 'ACTIVE',
        })),
    ];
    return rows;
  }

  async addStaff(user: AuthUser, dto: StaffCreateDto) {
    this.requireAdmin(user);
    const organizerId = await this.organizerIdFor(user);
    const email = dto.email.trim().toLowerCase();
    if (await this.prisma.user.findUnique({ where: { email } })) {
      throw new ConflictException('Someone already has that email.');
    }
    const password = randomBytes(12).toString('base64url');
    const [firstName, ...rest] = dto.name.trim().split(/\s+/);
    const roleName =
      dto.role === 'admin'
        ? 'ADMIN'
        : dto.role === 'gate'
          ? 'GATE_STAFF'
          : 'ORGANIZER_STAFF';
    const role = await this.prisma.role.findUniqueOrThrow({
      where: { name: roleName },
    });
    const created = await this.prisma.user.create({
      data: {
        email,
        passwordHash: await this.passwords.hash(password),
        firstName: firstName || dto.name,
        lastName: rest.join(' ') || '-',
        status: 'ACTIVE',
        emailVerifiedAt: new Date(),
        roles: { create: { roleId: role.id } },
      },
    });
    if (dto.role !== 'admin') {
      await this.prisma.organizerMember.create({
        data: {
          organizerId,
          userId: created.id,
          role: dto.role === 'gate' ? 'GATE' : 'STAFF',
          status: 'ACTIVE',
          joinedAt: new Date(),
        },
      });
    }
    await this.audit(user.id, 'staff.add', created.id);
    return { password };
  }

  /** Replaces a team member's forgotten password with a new random one, shown once to the admin who asked. */
  async resetStaffPassword(actor: AuthUser, id: string) {
    this.requireAdmin(actor);
    if (actor.id === id) {
      throw new BadRequestException('Change your own password on your account page.');
    }
    // Team members only: customers' accounts are in the same table.
    const person = await this.prisma.user.findFirst({
      where: {
        id,
        OR: [
          { roles: { some: { role: { name: { in: ['ADMIN', 'SUPER_ADMIN'] } } } } },
          { organizerMemberships: { some: { organizerId: await this.organizerIdFor(actor), status: { not: 'REMOVED' } } } },
        ],
      },
      select: { roles: { select: { role: { select: { name: true } } } } },
    });
    if (!person) {
      throw new NotFoundException('That person is not on your team.');
    }
    if (person.roles.some((row) => row.role.name === 'SUPER_ADMIN') && !actor.roles.includes('SUPER_ADMIN')) {
      throw new ForbiddenException("Only a super admin can change this person's password.");
    }
    const password = randomBytes(12).toString('base64url');
    await this.prisma.user.update({
      where: { id },
      data: { passwordHash: await this.passwords.hash(password), failedLogins: 0, lockedUntil: null },
    });
    await this.sessions.revokeAllForUser(id);
    await this.audit(actor.id, 'staff.password', id);
    return { password };
  }

  async setStaffActive(actor: AuthUser, id: string, active: boolean) {
    this.requireAdmin(actor);
    if (actor.id === id) {
      throw new BadRequestException("You can't close your own account.");
    }
    await this.prisma.user.update({
      where: { id },
      data: { status: active ? 'ACTIVE' : 'DEACTIVATED' },
    });
    if (!active) {
      await this.sessions.revokeAllForUser(id);
    }
    await this.audit(actor.id, active ? 'staff.reopen' : 'staff.close', id);
  }

  async listGateSlots(user: AuthUser, slotId?: string) {
    this.requireGate(user);
    const since = new Date(Date.now() - 86_400_000);
    const slots = await this.prisma.eventSlot.findMany({
      where: {
        startsAt: { gt: since },
        ...(slotId ? { id: slotId } : {}),
        event: { status: { not: 'CANCELLED' } },
      },
      include: {
        event: { include: { venue: true } },
        bookings: {
          where: { status: 'CONFIRMED' },
          include: { tickets: true },
        },
      },
      orderBy: { startsAt: 'asc' },
    });
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
    const open = slots.filter(
      (slot) =>
        slot.event.status === 'PUBLISHED' ||
        slot.bookings.some((booking) => booking.tickets.length > 0),
    );
    const listed = await this.listedByEvent(open.map((slot) => slot.eventId));
    const listArrived = await this.listArrivedBySlot(open.map((slot) => slot.id));
    return open.map((slot) => {
      const tickets = slot.bookings.flatMap((booking) => booking.tickets);
      const day = slot.startsAt.toLocaleDateString('en-CA', {
        timeZone: 'Asia/Kolkata',
      });
      return {
        id: slot.id,
        title: slot.event.title,
        venue: slot.event.venue.name,
        startsAt: slot.startsAt,
        today: day === today,
        arrived: tickets.filter((ticket) => ticket.checkedInAt).length,
        sold: tickets.length,
        listed: listed.get(slot.eventId) ?? 0,
        listArrived: listArrived.get(slot.id) ?? 0,
      };
    });
  }

  async checkIn(user: AuthUser, slotId: string, scanned: string) {
    this.requireGate(user);
    const code = readCode(scanned.slice(0, 200));
    if (!/^[0-9A-HJKMNP-TV-Z]{16}$/.test(code)) {
      return { outcome: 'unknown' as const };
    }
    const ticket = await this.prisma.ticket.findUnique({
      where: { tokenHash: hashToken(code) },
      include: {
        booking: { include: { slot: true, event: true, items: true } },
        ticketType: true,
      },
    });
    if (!ticket) {
      return { outcome: 'unknown' as const };
    }
    const result = await this.admit(user, slotId, ticket);
    if (result.outcome === 'enter') {
      await this.notifyGate(slotId, [result.id], true);
    }
    return result;
  }

  async findGuests(user: AuthUser, slotId: string, search: string) {
    this.requireGate(user);
    const slot = await this.requireGateSlot(slotId);
    const typed = search.trim().toLowerCase().slice(0, 100);
    const q = /^[+\d][\d\s()+-]*$/.test(typed) ? typed.replace(/\D/g, '') : typed;
    const bookings = await this.prisma.booking.findMany({
      where: {
        slotId,
        status: 'CONFIRMED',
        event: { status: { not: 'CANCELLED' } },
      },
      include: {
        tickets: { include: { ticketType: true }, orderBy: { position: 'asc' } },
        items: true,
      },
    });
    const settings = parseSettings(slot.event.settings);
    const paid = bookings
      .filter((row) => {
        if (!q) return true;
        const phone = (row.buyerPhone ?? '').replace(/\D/g, '');
        return [row.code, row.buyerName, row.buyerEmail, phone]
          .filter(Boolean)
          .join(' ')
          .toLowerCase()
          .includes(q);
      })
      .map((row) => ({
        id: row.id,
        code: row.code ?? '',
        list: '',
        name: row.buyerName ?? '',
        extras: this.addonsOnly(row.extras, settings.donations),
        answers: this.asAnswers(row.answers).map(({ question, value }) => ({
          question,
          value,
        })),
        tickets: row.tickets.map((ticket) => ({
          id: ticket.id,
          name: ticket.ticketType.name,
          section: parseRules(ticket.ticketType.rules).section,
          position: ticket.position,
          at: ticket.checkedInAt?.toISOString() ?? null,
        })),
      }));
    const guests = await this.prisma.listGuest.findMany({
      where: { list: { eventId: slot.eventId, kind: 'free' } },
      include: {
        list: true,
        entries: { where: { slotId } },
      },
    });
    const listed = guests
      .filter((guest) => {
        if (!typed) return true;
        return `${guest.name} ${guest.email} ${guest.list.name}`
          .toLowerCase()
          .includes(typed);
      })
      .map((guest) => ({
        id: guest.id,
        code: '',
        list: guest.list.name,
        name: guest.name,
        extras: [] as { name: string; count: number }[],
        answers: [] as { question: string; value: string }[],
        tickets: Array.from({ length: 1 + guest.plus }, (_, index) => {
          const place = index + 1;
          const entry = guest.entries.find((row) => row.place === place);
          return {
            id: `list:${guest.id}:${place}`,
            name: place === 1 ? 'Guest' : 'Extra person',
            section: '',
            position: place,
            at: entry?.at.toISOString() ?? null,
          };
        }),
      }));
    const all = [...paid, ...listed].sort((a, b) =>
      a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }),
    );
    return { more: all.length > 50, guests: all.slice(0, 50) };
  }

  async setArrived(
    user: AuthUser,
    slotId: string,
    ticketIds: string[],
    arrived: boolean,
  ) {
    this.requireGate(user);
    await this.requireGateSlot(slotId);
    const changed = await this.prisma.$transaction(async (tx) => {
      const tickets = await this.arriveTickets(tx, user, slotId, ticketIds, arrived);
      const people = await this.arriveListed(tx, user, slotId, ticketIds, arrived);
      return [...tickets, ...people];
    });
    if (changed.length) {
      await this.notifyGate(slotId, changed, arrived);
    }
    return changed;
  }

  async listGuestLists(user: AuthUser, eventId: string) {
    this.requireOrganizer(user);
    const event = await this.requireManagedEvent(user, eventId);
    const lists = await this.prisma.guestList.findMany({
      where: { eventId: event.id },
      include: {
        guests: {
          include: { entries: true },
          orderBy: { position: 'asc' },
        },
        booking: { include: HELD },
        ticketType: { select: { name: true } },
        slot: { select: { startsAt: true } },
        holds: {
          include: {
            booking: { include: HELD },
            ticketType: { select: { name: true } },
          },
          orderBy: { position: 'asc' },
        },
      },
      orderBy: { position: 'asc' },
    });
    const site = this.customerSite();
    return lists.map((list) => {
      const holds = list.kind === 'paid' ? this.paidHolds(list, site) : [];
      const first = holds[0];
      const booking = list.booking ?? list.holds[0]?.booking ?? null;
      const status = list.kind === 'paid' ? (first?.status ?? null) : null;
      return {
        id: list.id,
        name: list.name,
        most: list.most,
        kind: list.kind === 'paid' ? 'paid' : 'free',
        contactName: first?.contactName ?? list.contactName,
        contactPhone: first?.contactPhone ?? list.contactPhone,
        contactEmail: first?.contactEmail ?? list.contactEmail,
        ticketName: first?.ticketName ?? list.ticketType?.name ?? '',
        quantity: first?.quantity ?? list.quantity,
        unitPrice: first?.unitPrice ?? list.unitPriceMinor,
        total: holds.reduce((n, hold) => n + hold.total, 0) || (booking?.totalMinor ?? 0),
        payHours: first?.payHours ?? list.payHours,
        payBy: first?.payBy ?? booking?.expiresAt?.toISOString() ?? null,
        paidAt: first?.paidAt ?? booking?.confirmedAt?.toISOString() ?? null,
        status,
        payUrl: first?.payUrl ?? '',
        startsAt: list.slot?.startsAt.toISOString() ?? null,
        holds,
        guests: list.guests.map((guest) => ({
          id: guest.id,
          name: guest.name,
          email: guest.email,
          plus: guest.plus,
          arrived: guest.entries.length,
        })),
      };
    });
  }

  private paidHolds(
    list: {
      id: string;
      bookingId: string | null;
      contactName: string;
      contactPhone: string;
      contactEmail: string;
      quantity: number | null;
      unitPriceMinor: number | null;
      payHours: number | null;
      payToken: string | null;
      booking: HeldBooking | null;
      ticketType: { name: string } | null;
      holds: {
        id: string;
        contactName: string;
        contactPhone: string;
        contactEmail: string;
        quantity: number;
        unitPriceMinor: number;
        payHours: number;
        payToken: string | null;
        booking: HeldBooking | null;
        ticketType: { name: string } | null;
      }[];
    },
    site: string,
  ) {
    const rows = [
      ...(list.bookingId
        ? [{
            id: list.id,
            contactName: list.contactName,
            contactPhone: list.contactPhone,
            contactEmail: list.contactEmail,
            quantity: list.quantity,
            unitPriceMinor: list.unitPriceMinor,
            payHours: list.payHours,
            payToken: list.payToken,
            booking: list.booking,
            ticketType: list.ticketType,
          }]
        : []),
      ...list.holds,
    ];
    return rows.map((hold) => {
      const status = this.paidListStatus(hold.booking);
      return {
        id: hold.id,
        contactName: hold.contactName,
        contactPhone: hold.contactPhone,
        contactEmail: hold.contactEmail,
        ticketName: hold.ticketType?.name ?? '',
        quantity: hold.quantity,
        unitPrice: hold.unitPriceMinor,
        total: hold.booking?.totalMinor ?? 0,
        payHours: hold.payHours,
        payBy: hold.booking?.expiresAt?.toISOString() ?? null,
        paidAt: hold.booking?.confirmedAt?.toISOString() ?? null,
        status,
        startsAt: hold.booking?.slot?.startsAt.toISOString() ?? null,
        payUrl: status === 'unpaid' && hold.payToken ? `${site}/orders/${hold.payToken}` : '',
        tickets: (hold.booking?.items ?? []).map((item) => `${item.name || 'Ticket'} × ${item.quantity}`).join(', '),
        paidBy: status === 'paid' ? this.paidBy(hold.booking?.totalMinor ?? 0, hold.booking?.payments[0]) : '',
      };
    });
  }

  async changeGuestLists(user: AuthUser, eventId: string, input: unknown) {
    this.requireOrganizer(user);
    const event = await this.requireManagedEvent(user, eventId);
    if (event.status === 'CANCELLED') {
      throw new BadRequestException('This event was cancelled.');
    }
    const change = this.readListChange(input);
    if (change.do === 'paid') {
      return this.createPaidList(user, event, change);
    }
    if (change.do === 'link' || change.do === 'collect' || change.do === 'tickets' || change.do === 'cancel') {
      return this.actOnPaidList(user, event, change);
    }
    try {
      await this.prisma.$transaction(async (tx) => {
        if (change.do === 'save' && !change.id) {
          await tx.$queryRaw`SELECT id FROM events WHERE id = ${event.id}::uuid FOR UPDATE`;
          const n = await tx.guestList.count({ where: { eventId: event.id } });
          if (n >= 50) {
            throw new BadRequestException('An event can have 50 guest lists.');
          }
          await tx.guestList.create({
            data: {
              eventId: event.id,
              name: change.name,
              most: change.most,
              kind: change.kind === 'paid' ? 'paid' : 'free',
            },
          });
          return;
        }
        const locked = await tx.$queryRaw<{ id: string; most: number | null }[]>`
          SELECT id, most FROM guest_lists
          WHERE id = ${change.id}::uuid AND event_id = ${event.id}::uuid
          FOR UPDATE`;
        const list = locked[0];
        if (!list || !change.id) {
          throw new NotFoundException(
            'That no longer exists, or has changed. Please refresh the page.',
          );
        }
        if (change.do === 'delete') {
          await this.refuseIfArrived(tx, { listId: list.id });
          const paid = await tx.guestList.findUnique({
            where: { id: list.id },
            include: { booking: true, holds: { include: { booking: true } } },
          });
          const bookings = [paid?.booking, ...(paid?.holds.map((hold) => hold.booking) ?? [])].filter(
            (booking): booking is NonNullable<typeof booking> => !!booking,
          );
          if (paid?.kind === 'paid' && bookings.some((booking) => booking.status === 'CONFIRMED')) {
            throw new BadRequestException('This list is paid, so it stays.');
          }
          for (const booking of bookings) {
            if (HOLD_STATUSES.includes(booking.status as (typeof HOLD_STATUSES)[number])) {
              await tx.booking.update({
                where: { id: booking.id },
                data: { status: 'CANCELLED', cancelledAt: new Date() },
              });
            }
          }
          await tx.guestList.delete({ where: { id: list.id } });
          return;
        }
        if (change.do === 'remove') {
          const guest = await tx.listGuest.findFirst({
            where: { id: change.guest, listId: list.id },
          });
          if (!guest) {
            throw new NotFoundException(
              'That no longer exists, or has changed. Please refresh the page.',
            );
          }
          await this.refuseIfArrived(tx, { guestId: guest.id });
          await tx.listGuest.delete({ where: { id: guest.id } });
          return;
        }
        if (change.do === 'save') {
          await tx.guestList.update({
            where: { id: list.id },
            data: { name: change.name, most: change.most },
          });
        }
        if (change.do === 'add') {
          const paid = await tx.guestList.findUnique({
            where: { id: list.id },
            select: { kind: true },
          });
          if (paid?.kind === 'paid') {
            throw new BadRequestException('Add people to a paid list with the ticket hold form.');
          }
          const existing = await tx.listGuest.count({ where: { listId: list.id } });
          if (existing + change.guests.length > 2000) {
            throw new BadRequestException(
              'A list can have 2,000 guests. Start another one.',
            );
          }
          await tx.listGuest.createMany({
            data: change.guests.map((guest) => ({
              listId: list.id,
              name: guest.name,
              email: guest.email,
              plus: guest.plus,
            })),
          });
        }
        if (change.do === 'save' || change.do === 'add') {
          const guests = await tx.listGuest.findMany({
            where: { listId: list.id },
            select: { plus: true },
          });
          const people = guests.reduce((n, guest) => n + 1 + guest.plus, 0);
          const most = change.do === 'save' ? change.most : list.most;
          if (most !== null && people > most) {
            throw new BadRequestException(
              `That makes ${people} people, and the list takes ${most}.`,
            );
          }
          if (guests.length > 2000) {
            throw new BadRequestException(
              'A list can have 2,000 guests. Start another one.',
            );
          }
        }
      });
    } catch (error) {
      this.listWriteError(error);
    }
    await this.audit(
      user.id,
      `list.${change.do}`,
      event.id,
    );
  }

  private customerSite() {
    return (
      this.config.get<string>('CUSTOMER_SITE_URL')?.trim() ||
      this.config.get<string>('CORS_ORIGINS')?.split(',')[0]?.trim() ||
      'http://localhost:3001'
    ).replace(/\/$/, '');
  }

  /** How a booking was paid: online, one of PAID_BY, offline when nobody recorded it, or empty when it was free. */
  private paidBy(total: number, payment?: { provider: string; paidBy: string | null }) {
    if (!total || !payment) return '';
    return payment.provider === 'OFFLINE' ? (payment.paidBy ?? 'offline') : 'online';
  }

  private paidListStatus(
    booking: { status: string; expiresAt: Date | null } | null,
  ): 'unpaid' | 'paid' | 'late' | 'cancelled' {
    if (!booking || ['CANCELLED', 'REFUND_DUE', 'REFUNDED'].includes(booking.status)) return 'cancelled';
    if (booking.status === 'CONFIRMED') return 'paid';
    if (booking.status === 'EXPIRED') return 'late';
    if (
      HOLD_STATUSES.includes(booking.status as (typeof HOLD_STATUSES)[number]) &&
      booking.expiresAt &&
      booking.expiresAt.getTime() <= Date.now()
    ) {
      return 'late';
    }
    return 'unpaid';
  }

  /** The event's list of people who booked by phone, made the first time. The caller holds the lock on the event. */
  private async phoneList(tx: Prisma.TransactionClient, eventId: string) {
    const found = await tx.guestList.findFirst({ where: { eventId, kind: 'paid', name: PHONE_LIST }, orderBy: { position: 'asc' } });
    return (found ?? (await tx.guestList.create({ data: { eventId, name: PHONE_LIST, kind: 'paid' } }))).id;
  }

  private async createPaidList(
    user: AuthUser,
    event: Awaited<ReturnType<StoreService['requireManagedEvent']>>,
    change: {
      id: string;
      contactName: string;
      contactPhone: string;
      contactEmail: string;
      slotId: string;
      items: { ticketTypeId: string; quantity: number; unitPriceMinor: number }[];
      payMinutes: number;
      collect: boolean;
      paidBy: string | null;
    },
  ) {
    const slot = event.slots.find((row) => row.id === change.slotId);
    const items = change.items.flatMap((item) => {
      const type = event.ticketTypes.find((row) => row.id === item.ticketTypeId);
      return type ? [{ ...item, type }] : [];
    });
    if (!slot || items.length < change.items.length) {
      throw new BadRequestException('Choose a date and a ticket.');
    }
    if (slot.startsAt.getTime() <= Date.now()) {
      throw new BadRequestException('Choose a date still to come.');
    }
    items.forEach((item) => this.assertPrice(item.unitPriceMinor));
    const settings = parseSettings(event.settings);
    const sums = priceCart(
      items.map(({ type, quantity, unitPriceMinor }) => ({
        id: type.id,
        price: unitPriceMinor,
        count: quantity,
        amount: unitPriceMinor,
        admits: type.admits,
        rules: parseRules(type.rules),
      })),
      [],
      { ...settings, promos: [] },
      '',
      indiaNow(),
    );
    if (sums.total > 0 && sums.total < 100) {
      throw new BadRequestException('The smallest payment is ₹1, or free.');
    }
    const token = randomBytes(32).toString('base64url');
    const holdUntil = new Date(Date.now() + change.payMinutes * 60_000);
    const expiresAt = holdUntil.getTime() < slot.startsAt.getTime() ? holdUntil : slot.startsAt;
    if (expiresAt.getTime() <= Date.now()) {
      throw new BadRequestException('Choose a time to pay that is still to come.');
    }

    const created = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM events WHERE id = ${event.id}::uuid FOR UPDATE`;
      const listId = change.id || (await this.phoneList(tx, event.id));
      const locked = await tx.$queryRaw<{ id: string; kind: string }[]>`
        SELECT id, kind FROM guest_lists
        WHERE id = ${listId}::uuid AND event_id = ${event.id}::uuid
        FOR UPDATE`;
      if (!locked[0] || locked[0].kind !== 'paid') {
        throw new NotFoundException(
          'That no longer exists, or has changed. Please refresh the page.',
        );
      }
      const n = await tx.guestListHold.count({ where: { listId } });
      if (n >= 2000) {
        throw new BadRequestException('A list can have 2,000 people. Start another one.');
      }
      await tx.$queryRaw`SELECT id FROM event_slots WHERE id = ${slot.id}::uuid FOR UPDATE`;
      if (
        !(await this.fits(
          tx,
          slot.id,
          slot.capacity,
          items.map(({ type, quantity }) => ({ type, count: quantity })),
          [],
          event.ticketTypes,
          settings,
        ))
      ) {
        throw new ConflictException('There are not enough tickets left for that.');
      }
      const booking = await tx.booking.create({
        data: {
          eventId: event.id,
          slotId: slot.id,
          status: 'RESERVED',
          currency: 'INR',
          subtotalMinor: sums.total - sums.fee,
          discountMinor: sums.discount,
          feeMinor: sums.fee,
          totalMinor: sums.total,
          extras: [],
          promos: [],
          answers: [],
          idempotencyKey: `list:${hashToken(token)}`,
          code: bookingCode(),
          tokenHash: hashToken(token),
          buyerName: change.contactName,
          buyerEmail: change.contactEmail,
          buyerPhone: change.contactPhone,
          expiresAt,
          items: {
            create: items.map(({ type, quantity, unitPriceMinor }) => ({
              ticketTypeId: type.id,
              quantity,
              admits: type.admits,
              name: type.name,
              unitPriceMinor,
              discountMinor: 0,
              totalMinor: unitPriceMinor * quantity,
            })),
          },
        },
      });
      const hold = await tx.guestListHold.create({
        data: {
          listId,
          bookingId: booking.id,
          contactName: change.contactName,
          contactPhone: change.contactPhone,
          contactEmail: change.contactEmail,
          slotId: slot.id,
          // The list shows one line. Every ticket is on the booking.
          ticketTypeId: items[0].type.id,
          quantity: items.reduce((n, item) => n + item.quantity, 0),
          unitPriceMinor: items[0].unitPriceMinor,
          payHours: Math.ceil(change.payMinutes / 60), // whole hours only; the booking's expiresAt is what counts
          payToken: token,
        },
      });
      return { booking, hold };
    });

    // With a payment link, the Razorpay order opens when the guest follows it, so nothing here depends on Razorpay.
    try {
      if (created.booking.totalMinor === 0) {
        await this.payments.confirmGuestFree(created.booking.id);
      } else if (change.collect) {
        await this.payments.confirmStaffPaid(created.booking.id, change.paidBy);
      }
    } catch (error) {
      // The team will try again, so these tickets must not stay held. One that was confirmed stays.
      await this.prisma.booking.updateMany({
        where: { id: created.booking.id, status: { in: [...HOLD_STATUSES] } },
        data: { status: 'CANCELLED', cancelledAt: new Date() },
      });
      throw error;
    }

    const payUrl = `${this.customerSite()}/orders/${token}`;
    if (!change.collect && created.booking.totalMinor > 0) {
      await this.mail.sendPayLink({
        to: change.contactEmail,
        name: change.contactName,
        bookingId: created.booking.id,
        url: payUrl,
        payBy: expiresAt,
      }).catch(() => undefined);
    }
    await this.audit(user.id, 'list.paid', event.id);
    return { id: created.hold.id, payUrl: created.booking.totalMinor > 0 && !change.collect ? payUrl : '' };
  }

  private async actOnPaidList(
    user: AuthUser,
    event: Awaited<ReturnType<StoreService['requireManagedEvent']>>,
    change: { do: 'link' | 'collect' | 'tickets' | 'cancel'; id: string; paidBy?: string | null },
  ) {
    const hold = await this.prisma.guestListHold.findFirst({
      where: { id: change.id, list: { eventId: event.id, kind: 'paid' } },
      include: { booking: true },
    });
    const list = hold
      ? null
      : await this.prisma.guestList.findFirst({
          where: { id: change.id, eventId: event.id, kind: 'paid' },
          include: { booking: true },
        });
    const booking = hold?.booking ?? list?.booking ?? null;
    const payToken = hold?.payToken ?? list?.payToken ?? null;
    const contactEmail = hold?.contactEmail ?? list?.contactEmail ?? '';
    const contactName = hold?.contactName ?? list?.contactName ?? '';
    if (!booking) {
      throw new NotFoundException('That no longer exists, or has changed. Please refresh the page.');
    }
    const status = this.paidListStatus(booking);
    const changed =
      status === 'paid' ? 'This booking is already paid.'
      : status === 'late' ? 'The time to pay ran out, so these tickets are back on sale. To book them again, use Add booking.'
      : 'This booking was cancelled, so nothing more can be done with it.';
    if (change.do === 'link') {
      if (status !== 'unpaid' || !payToken) {
        throw new BadRequestException(changed);
      }
      const payUrl = `${this.customerSite()}/orders/${payToken}`;
      await this.mail.sendPayLink({
        to: contactEmail,
        name: contactName,
        bookingId: booking.id,
        url: payUrl,
        payBy: booking.expiresAt ?? new Date(),
      });
      await this.audit(user.id, 'list.link', event.id);
      return { payUrl };
    }
    if (change.do === 'collect') {
      if (status === 'paid') return { payUrl: '' };
      if (status !== 'unpaid') {
        throw new BadRequestException(changed);
      }
      await this.payments.confirmStaffPaid(booking.id, change.paidBy);
      await this.audit(user.id, 'list.collect', event.id);
      return { payUrl: '' };
    }
    if (change.do === 'tickets') {
      if (status !== 'paid') {
        throw new BadRequestException('Tickets can be sent once the booking is paid.');
      }
      await this.payments.resendGuestTickets(booking.id);
      await this.audit(user.id, 'list.tickets', event.id);
      return { payUrl: '' };
    }
    if (status === 'paid') {
      throw new BadRequestException(changed);
    }
    if (status !== 'cancelled') {
      const { count } = await this.prisma.booking.updateMany({
        where: { id: booking.id, status: { notIn: ['CONFIRMED', 'REFUND_DUE', 'REFUNDED'] } },
        data: { status: 'CANCELLED', cancelledAt: new Date() },
      });
      if (!count) {
        throw new ConflictException('This was paid just now, so it stays.');
      }
    }
    await this.audit(user.id, 'list.cancel', event.id);
    return { payUrl: '' };
  }

  me(user: AuthUser) {
    return {
      id: user.id,
      email: user.email,
      name: `${user.firstName} ${user.lastName}`.trim(),
      role: this.staffRole(user),
    };
  }

  private async admit(
    user: AuthUser,
    slotId: string,
    ticket: {
      id: string;
      position: number;
      status: string;
      checkedInAt: Date | null;
      checkedInBy: string | null;
      booking: {
        id: string;
        buyerName: string | null;
        status: string;
        slotId: string | null;
        event: { title: string; status: string };
        slot: { startsAt: Date } | null;
        items: { ticketTypeId: string; name: string }[];
      };
      ticketType: { name: string };
    },
  ) {
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM tickets WHERE id = ${ticket.id}::uuid FOR UPDATE`;
      const current = await tx.ticket.findUniqueOrThrow({
        where: { id: ticket.id },
        include: {
          booking: { include: { slot: true, event: true } },
          ticketType: true,
        },
      });
      if (
        current.booking.status !== 'CONFIRMED' ||
        current.booking.event.status === 'CANCELLED' ||
        (current.status !== 'VALID' && current.status !== 'CHECKED_IN')
      ) {
        if (current.status === 'CHECKED_IN') {
          // handled below
        } else {
          return {
            outcome: 'cancelled' as const,
            guest: current.booking.buyerName ?? '',
          };
        }
      }
      if (current.booking.slotId && current.booking.slotId !== slotId) {
        return {
          outcome: 'wrong-date' as const,
          title: current.booking.event.title,
          startsAt: current.booking.slot?.startsAt.toISOString() ?? '',
        };
      }
      const of = await tx.ticket.count({ where: { bookingId: current.bookingId } });
      if (current.checkedInAt || current.status === 'CHECKED_IN') {
        const staff = current.checkedInBy
          ? await tx.user.findUnique({ where: { id: current.checkedInBy } })
          : null;
        return {
          outcome: 'used' as const,
          guest: current.booking.buyerName ?? '',
          ticket: current.ticketType.name,
          at: current.checkedInAt?.toISOString() ?? '',
          secondsAgo: current.checkedInAt
            ? Math.max(
                0,
                Math.floor((Date.now() - current.checkedInAt.getTime()) / 1000),
              )
            : 0,
          by: staff ? `${staff.firstName} ${staff.lastName}`.trim() : '',
          of,
        };
      }
      const updated = await tx.ticket.updateMany({
        where: { id: current.id, status: 'VALID' },
        data: {
          status: 'CHECKED_IN',
          checkedInAt: new Date(),
          checkedInBy: user.id,
        },
      });
      if (updated.count !== 1) {
        return {
          outcome: 'used' as const,
          guest: current.booking.buyerName ?? '',
          ticket: current.ticketType.name,
          at: new Date().toISOString(),
          secondsAgo: 0,
          by: '',
          of,
        };
      }
      await tx.checkIn.create({
        data: {
          ticketId: current.id,
          eventId: current.eventId,
          staffUserId: user.id,
          result: 'SUCCESS',
        },
      });
      const others = await tx.ticket.findMany({
        where: {
          bookingId: current.bookingId,
          id: { not: current.id },
          checkedInAt: null,
        },
        orderBy: { position: 'asc' },
        select: { id: true },
      });
      const settings = parseSettings(current.booking.event.settings);
      return {
        outcome: 'enter' as const,
        id: current.id,
        guest: current.booking.buyerName ?? '',
        ticket: current.ticketType.name,
        position: current.position,
        of,
        section: parseRules(current.ticketType.rules).section,
        extras: this.addonsOnly(current.booking.extras, settings.donations),
        others: others.map((row) => row.id),
      };
    });
  }

  private async listedByEvent(eventIds: string[]) {
    const counts = new Map<string, number>();
    if (!eventIds.length) return counts;
    const lists = await this.prisma.guestList.findMany({
      where: { eventId: { in: [...new Set(eventIds)] }, kind: 'free' },
      include: { guests: { select: { plus: true } } },
    });
    for (const list of lists) {
      const people = list.guests.reduce((n, guest) => n + 1 + guest.plus, 0);
      counts.set(list.eventId, (counts.get(list.eventId) ?? 0) + people);
    }
    return counts;
  }

  private async listArrivedBySlot(slotIds: string[]) {
    const counts = new Map<string, number>();
    if (!slotIds.length) return counts;
    const rows = await this.prisma.listEntry.groupBy({
      by: ['slotId'],
      where: { slotId: { in: slotIds } },
      _count: { _all: true },
    });
    for (const row of rows) {
      counts.set(row.slotId, row._count._all);
    }
    return counts;
  }

  private async requireGateSlot(slotId: string) {
    const slot = await this.prisma.eventSlot.findFirst({
      where: { id: slotId, event: { status: { not: 'CANCELLED' } } },
      include: { event: true },
    });
    if (!slot) {
      throw new NotFoundException('That date is not open');
    }
    return slot;
  }

  private addonsOnly(
    extras: Prisma.JsonValue,
    donations: { id: string }[],
  ): { name: string; count: number }[] {
    return this.asExtras(extras)
      .filter((extra) => !donations.some((donation) => donation.id === extra.id))
      .map(({ name, count }) => ({ name, count }));
  }

  private async arriveTickets(
    tx: Prisma.TransactionClient,
    user: AuthUser,
    slotId: string,
    ticketIds: string[],
    arrived: boolean,
  ) {
    const ids = [...new Set(ticketIds.filter((id) => this.isUuid(id)))].sort();
    for (const id of ids) {
      await tx.$queryRaw`SELECT id FROM tickets WHERE id = ${id}::uuid FOR UPDATE`;
    }
    if (!ids.length) return [];
    const rows = await tx.ticket.findMany({
      where: {
        id: { in: ids },
        booking: {
          slotId,
          status: 'CONFIRMED',
          event: { status: { not: 'CANCELLED' } },
        },
        status: arrived ? 'VALID' : 'CHECKED_IN',
      },
      select: { id: true, bookingId: true },
    });
    if (!rows.length) return [];
    await tx.ticket.updateMany({
      where: { id: { in: rows.map((row) => row.id) } },
      data: arrived
        ? { status: 'CHECKED_IN', checkedInAt: new Date(), checkedInBy: user.id }
        : { status: 'VALID', checkedInAt: null, checkedInBy: null },
    });
    if (arrived) {
      const tickets = await tx.ticket.findMany({
        where: { id: { in: rows.map((row) => row.id) } },
        select: { id: true, eventId: true },
      });
      await tx.checkIn.createMany({
        data: tickets.map((ticket) => ({
          ticketId: ticket.id,
          eventId: ticket.eventId,
          staffUserId: user.id,
          result: 'SUCCESS' as const,
        })),
      });
    } else {
      await tx.checkIn.deleteMany({
        where: { ticketId: { in: rows.map((row) => row.id) }, result: 'SUCCESS' },
      });
      const byBooking = new Map<string, number>();
      for (const row of rows) {
        byBooking.set(row.bookingId, (byBooking.get(row.bookingId) ?? 0) + 1);
      }
      for (const [bookingId, count] of byBooking) {
        await tx.auditLog.create({
          data: {
            actorUserId: user.id,
            action: 'ticket.undo',
            resourceType: 'store',
            resourceId: bookingId,
            metadata: { tickets: count },
          },
        });
      }
    }
    return rows.map((row) => row.id);
  }

  private async arriveListed(
    tx: Prisma.TransactionClient,
    user: AuthUser,
    slotId: string,
    ticketIds: string[],
    arrived: boolean,
  ) {
    const asked = ticketIds
      .map((id) => /^list:([0-9a-f-]{36}):(\d{1,2})$/i.exec(id))
      .filter((match): match is RegExpExecArray => match !== null)
      .map((match) => ({ guestId: match[1], place: Number(match[2]) }));
    const guestIds = [...new Set(asked.map((row) => row.guestId))].sort();
    for (const id of guestIds) {
      await tx.$queryRaw`SELECT id FROM list_guests WHERE id = ${id}::uuid FOR UPDATE`;
    }
    if (!asked.length) return [];
    const guests = await tx.listGuest.findMany({
      where: {
        id: { in: guestIds },
        list: { event: { slots: { some: { id: slotId } }, status: { not: 'CANCELLED' } } },
      },
    });
    const byId = new Map(guests.map((guest) => [guest.id, guest]));
    const changed: string[] = [];
    const undone = new Map<string, number>();
    const ordered = [...asked].sort(
      (a, b) => a.guestId.localeCompare(b.guestId) || a.place - b.place,
    );
    for (const row of ordered) {
      const guest = byId.get(row.guestId);
      if (!guest || row.place < 1 || row.place > 1 + guest.plus) continue;
      const id = `list:${guest.id}:${row.place}`;
      if (arrived) {
        try {
          await tx.listEntry.create({
            data: {
              guestId: guest.id,
              slotId,
              place: row.place,
              staffUserId: user.id,
            },
          });
          changed.push(id);
        } catch (error) {
          if (!this.isUnique(error)) throw error;
        }
      } else {
        const gone = await tx.listEntry.deleteMany({
          where: { guestId: guest.id, slotId, place: row.place },
        });
        if (gone.count) {
          changed.push(id);
          undone.set(guest.id, (undone.get(guest.id) ?? 0) + 1);
        }
      }
    }
    for (const [guestId, people] of undone) {
      await tx.auditLog.create({
        data: {
          actorUserId: user.id,
          action: 'list.undo',
          resourceType: 'store',
          resourceId: guestId,
          metadata: { people },
        },
      });
    }
    return changed;
  }

  private async notifyGate(slotId: string, tickets: string[], arrived: boolean) {
    const counts = (await this.prisma.eventSlot.findUnique({
      where: { id: slotId },
      include: {
        event: true,
        bookings: { where: { status: 'CONFIRMED' }, include: { tickets: true } },
      },
    })) ?? null;
    if (!counts) return;
    const ticketsIn = counts.bookings.flatMap((booking) => booking.tickets);
    const listed = await this.listedByEvent([counts.eventId]);
    const listArrived = await this.listArrivedBySlot([slotId]);
    await this.live.publish(slotId, [
      {
        type: 'count',
        arrived: ticketsIn.filter((ticket) => ticket.checkedInAt).length,
        sold: ticketsIn.length,
        listed: listed.get(counts.eventId) ?? 0,
        listArrived: listArrived.get(slotId) ?? 0,
      },
      { type: 'arrivals', tickets, arrived },
    ]);
  }

  private async writeFirstLists(
    tx: Prisma.TransactionClient,
    eventId: string,
    lists: {
      name: string;
      most: number | null;
      guests: { name: string; email: string; plus: number }[];
    }[],
  ) {
    if (lists.length > 50) {
      throw new BadRequestException('An event can have 50 guest lists.');
    }
    const names = new Set<string>();
    for (const list of lists) {
      const key = list.name.toLowerCase();
      if (names.has(key)) {
        throw new BadRequestException('You already have a list with that name.');
      }
      names.add(key);
      if (list.guests.length > 2000) {
        throw new BadRequestException(
          'A list can have 2,000 guests. Start another one.',
        );
      }
      const people = list.guests.reduce((n, guest) => n + 1 + guest.plus, 0);
      if (list.most !== null && people > list.most) {
        throw new BadRequestException(
          `That makes ${people} people, and the list takes ${list.most}.`,
        );
      }
      const saved = await tx.guestList.create({
        data: { eventId, name: list.name, most: list.most },
      });
      if (list.guests.length) {
        await tx.listGuest.createMany({
          data: list.guests.map((guest) => ({
            listId: saved.id,
            name: guest.name,
            email: guest.email,
            plus: guest.plus,
          })),
        });
      }
    }
  }

  private async refuseIfArrived(
    tx: Prisma.TransactionClient,
    where: { listId?: string; guestId?: string },
  ) {
    const n = await tx.listEntry.count({
      where: where.guestId
        ? { guestId: where.guestId }
        : { guest: { listId: where.listId } },
    });
    if (n) {
      throw new BadRequestException(
        'Someone here has already arrived, so this has to stay.',
      );
    }
  }

  private listWriteError(error: unknown): never {
    if (error instanceof BadRequestException || error instanceof NotFoundException) {
      throw error;
    }
    if (this.isUnique(error)) {
      throw new BadRequestException('That already exists.');
    }
    if (this.isForeign(error)) {
      throw new BadRequestException(
        'Someone here has already arrived, so this has to stay.',
      );
    }
    throw error;
  }

  private isUuid(value: string) {
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      value,
    );
  }

  private isUnique(error: unknown) {
    return (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      (error as { code?: string }).code === 'P2002'
    );
  }

  private isForeign(error: unknown) {
    return (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      (error as { code?: string }).code === 'P2003'
    );
  }

  private readListChange(input: unknown) {
    const row = input && typeof input === 'object' ? (input as Record<string, unknown>) : {};
    const action = row.do;
    if (action === 'paid') {
      return this.readPaidList(row);
    }
    if (action === 'save') {
      const name = String(row.name ?? '').trim();
      const most =
        row.most === null || row.most === undefined || row.most === ''
          ? null
          : Number(row.most);
      if (!name || name.length > 60) {
        throw new BadRequestException('Name of the list is required');
      }
      if (most !== null && (!Number.isInteger(most) || most < 1 || most > 99_999)) {
        throw new BadRequestException('Enter 1 or more, or leave it empty for no limit.');
      }
      const id = typeof row.id === 'string' ? row.id : '';
      if (id && !this.isUuid(id)) {
        throw new NotFoundException(
          'That no longer exists, or has changed. Please refresh the page.',
        );
      }
      const kind = row.kind === 'paid' ? 'paid' as const : 'free' as const;
      return { do: 'save' as const, id, name, most, kind };
    }
    const id = typeof row.id === 'string' ? row.id : '';
    if (!this.isUuid(id)) {
      throw new NotFoundException(
        'That no longer exists, or has changed. Please refresh the page.',
      );
    }
    if (action === 'delete') {
      return { do: 'delete' as const, id };
    }
    if (action === 'remove') {
      const guest = typeof row.guest === 'string' ? row.guest : '';
      if (!this.isUuid(guest)) {
        throw new NotFoundException(
          'That no longer exists, or has changed. Please refresh the page.',
        );
      }
      return { do: 'remove' as const, id, guest };
    }
    if (action === 'add') {
      const guests = Array.isArray(row.guests) ? row.guests : [];
      if (!guests.length || guests.length > 2000) {
        throw new BadRequestException('Please check the form.');
      }
      return {
        do: 'add' as const,
        id,
        guests: guests.map((item) => this.readListed(item)),
      };
    }
    if (action === 'link') return { do: 'link' as const, id };
    if (action === 'collect') return { do: 'collect' as const, id, paidBy: this.readPaidBy(row.paidBy) };
    if (action === 'tickets') return { do: 'tickets' as const, id };
    if (action === 'cancel') return { do: 'cancel' as const, id };
    throw new BadRequestException('Please check the form.');
  }

  private readPaidList(row: Record<string, unknown>) {
    const id = typeof row.id === 'string' ? row.id : '';
    // No list means the event's own list of phone bookings.
    if (id && !this.isUuid(id)) {
      throw new NotFoundException(
        'That no longer exists, or has changed. Please refresh the page.',
      );
    }
    const contactName = String(row.contactName ?? '').trim();
    const contactPhone = String(row.contactPhone ?? '').trim();
    const contactEmail = String(row.contactEmail ?? '').trim().toLowerCase();
    const slotId = typeof row.slotId === 'string' ? row.slotId : '';
    // An older dashboard sends hours, up to 7 days.
    const payMinutes = Number(row.payMinutes ?? Math.min(Number(row.payHours) * 60, 120));
    if (!contactName || contactName.length > 100) {
      throw new BadRequestException('Enter the ticket hold name.');
    }
    const phoneDigits = contactPhone.replace(/\D/g, '').length;
    if (!/^\+?[\d\s().-]+$/.test(contactPhone) || phoneDigits < 7 || phoneDigits > 15) {
      throw new BadRequestException('Enter a full phone number.');
    }
    if (!contactEmail || contactEmail.length > 100 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contactEmail)) {
      throw new BadRequestException('Enter a full email address, like name@example.com.');
    }
    // An older dashboard sends its one ticket type without `items`.
    const items = (Array.isArray(row.items) ? row.items : [row]).map((item: unknown) => {
      const one = item && typeof item === 'object' ? (item as Record<string, unknown>) : {};
      const ticketTypeId = typeof one.ticketTypeId === 'string' ? one.ticketTypeId : '';
      const quantity = Number(one.quantity);
      const unitPriceMinor = Number(one.unitPriceMinor);
      if (!this.isUuid(ticketTypeId)) {
        throw new BadRequestException('Choose a date and a ticket.');
      }
      if (!Number.isInteger(quantity) || quantity < 1 || quantity > 1000) {
        throw new BadRequestException('Enter how many tickets, 1 or more.');
      }
      if (!Number.isInteger(unitPriceMinor) || unitPriceMinor < 0) {
        throw new BadRequestException('Enter the agreed price in rupees.');
      }
      return { ticketTypeId, quantity, unitPriceMinor };
    });
    if (!this.isUuid(slotId) || !items.length) {
      throw new BadRequestException('Choose a date and a ticket.');
    }
    if (new Set(items.map((item) => item.ticketTypeId)).size < items.length) {
      throw new BadRequestException('The same ticket is there twice.');
    }
    if (!Number.isInteger(payMinutes) || payMinutes < 10 || payMinutes > 120) {
      throw new BadRequestException('Hold the tickets for 10 minutes to 2 hours.');
    }
    return {
      do: 'paid' as const,
      id,
      contactName,
      contactPhone,
      contactEmail,
      slotId,
      items,
      payMinutes,
      collect: row.collect === true,
      paidBy: this.readPaidBy(row.paidBy),
    };
  }

  /** Empty is allowed: an older dashboard doesn't ask. */
  private readPaidBy(input: unknown) {
    if (input === undefined || input === null || input === '') return null;
    if (typeof input !== 'string' || !PAID_BY.includes(input)) {
      throw new BadRequestException('Choose how they paid.');
    }
    return input;
  }

  private readListed(input: unknown) {
    const row = input && typeof input === 'object' ? (input as Record<string, unknown>) : {};
    const name = String(row.name ?? '').trim();
    const email = String(row.email ?? '').trim();
    const plus = Number(row.plus ?? 0);
    if (!name || name.length > 100) {
      throw new BadRequestException('Name is required');
    }
    if (email && (email.length > 100 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) {
      throw new BadRequestException("The email isn't complete");
    }
    if (!Number.isInteger(plus) || plus < 0 || plus > 20) {
      throw new BadRequestException('Please check the form.');
    }
    return { name, email, plus };
  }

  private async toBookable(
    event: {
      id: string;
      slug: string;
      title: string;
      summary: string | null;
      description: string | null;
      about: string;
      duration: string | null;
      imageId: string | null;
      imageAlt: string;
      coverImageUrl: string | null;
      settings: Prisma.JsonValue;
      venue: { name: string };
      category: { name: string };
      slots: { id: string; startsAt: Date; capacity: number }[];
      ticketTypes: TicketRow[];
    },
    pass = '',
  ) {
    const settings = parseSettings(event.settings);
    const locked =
      settings.access === 'password' &&
      !samePass(pass, passFor(settings.password));
    const base = {
      id: event.slug,
      title: event.title,
      description: event.summary ?? event.description ?? '',
      about: event.about,
      category: event.category.name,
      venue: event.venue.name,
      duration: event.duration,
      imageSrc: event.imageId ? `/photos/${event.imageId}` : event.coverImageUrl ?? '',
      imageAlt: event.imageAlt || event.title,
      locked,
    };
    if (locked) {
      return {
        ...base,
        settings: { ...publicSettings(settings), addons: [], donations: [], promos: [], questions: [] },
        codes: false,
        slots: [],
        ticketTypes: [],
      };
    }
    const left = await this.promosLeft(event.id, settings.promos);
    const slots = [];
    for (const slot of event.slots) {
      const usage = await this.slotUsage(slot.id);
      slots.push({
        id: slot.id,
        startsAt: slot.startsAt.toISOString(),
        left: Math.max(0, slot.capacity - usage.peoplePaid - usage.peopleHeld),
        sold: usage.soldByType,
        extras: usage.extras,
      });
    }
    const types = event.ticketTypes.map((type) => this.toTicket(type));
    return {
      ...base,
      settings: {
        ...publicSettings(settings),
        promos: publicSettings(settings).promos.filter((promo) => left[promo.id] !== 0),
      },
      codes: settings.promos.some((promo) => promo.kind === 'code'),
      slots,
      ticketTypes: types.filter((type) => !type.rules.hidden),
    };
  }

  private toTicket(type: TicketRow) {
    return {
      id: type.id,
      name: type.name,
      description: type.description ?? '',
      price: type.priceMinor,
      admits: type.admits,
      quantity: type.quantity,
      rules: parseRules(type.rules),
    };
  }

  private async slotUsage(slotId: string, tx: Prisma.TransactionClient | PrismaService = this.prisma) {
    const bookings = await tx.booking.findMany({
      where: {
        slotId,
        OR: [
          { status: 'CONFIRMED' },
          {
            status: { in: [...HOLD_STATUSES] },
            expiresAt: { gt: new Date() },
          },
        ],
      },
      include: { items: true },
    });
    const soldByType: Record<string, number> = {};
    const extras: Record<string, number> = {};
    let peoplePaid = 0;
    let peopleHeld = 0;
    let revenue = 0;
    for (const booking of bookings) {
      const people = booking.items.reduce(
        (n, item) => n + item.quantity * item.admits,
        0,
      );
      if (booking.status === 'CONFIRMED') {
        peoplePaid += people;
        revenue += booking.totalMinor - booking.feeMinor;
      } else {
        peopleHeld += people;
      }
      for (const item of booking.items) {
        soldByType[item.ticketTypeId] =
          (soldByType[item.ticketTypeId] ?? 0) + item.quantity;
      }
      for (const extra of this.asExtras(booking.extras)) {
        extras[extra.id] = (extras[extra.id] ?? 0) + extra.count;
      }
    }
    return { peoplePaid, peopleHeld, revenue, soldByType, extras };
  }

  private async fits(
    tx: Prisma.TransactionClient,
    slotId: string,
    capacity: number,
    lines: { type: { id: string; admits: number; quantity: number | null }; count: number }[],
    extras: Sums['extras'],
    types: TicketRow[],
    settings: Settings,
  ) {
    const live = await tx.booking.findMany({
      where: {
        slotId,
        OR: [
          { status: 'CONFIRMED' },
          {
            status: { in: [...HOLD_STATUSES] },
            expiresAt: { gt: new Date() },
          },
        ],
      },
      include: { items: true },
    });
    const usedPeople = live.reduce(
      (sum, row) =>
        sum + row.items.reduce((n, item) => n + item.quantity * item.admits, 0),
      0,
    );
    const needPeople = lines.reduce(
      (sum, line) => sum + line.count * line.type.admits,
      0,
    );
    if (usedPeople + needPeople > capacity) {
      return false;
    }
    const usedExtras: Record<string, number> = {};
    for (const booking of live) {
      for (const extra of this.asExtras(booking.extras)) {
        usedExtras[extra.id] = (usedExtras[extra.id] ?? 0) + extra.count;
      }
    }
    if (
      extras.some((extra) => {
        const addon = settings.addons.find((row) => row.id === extra.id);
        return addon && (usedExtras[extra.id] ?? 0) + extra.count > addon.quantity;
      })
    ) {
      return false;
    }
    const parsed = types.map((type) => ({ ...type, rules: parseRules(type.rules) }));
    return lines.every((line) => {
      if (line.type.quantity != null) {
        const used = live.reduce(
          (sum, row) =>
            sum +
            row.items
              .filter((item) => item.ticketTypeId === line.type.id)
              .reduce((n, item) => n + item.quantity, 0),
          0,
        );
        if (used + line.count > line.type.quantity) {
          return false;
        }
      }
      const rules = parsed.find((type) => type.id === line.type.id)?.rules;
      if (!rules?.section || rules.places === null) {
        return true;
      }
      const mates = parsed.filter((type) => type.rules.section === rules.section).map((type) => type.id);
      const inSection =
        live.reduce(
          (n, row) =>
            n +
            row.items
              .filter((item) => mates.includes(item.ticketTypeId))
              .reduce((sum, item) => sum + item.quantity * item.admits, 0),
          0,
        ) +
        lines
          .filter((item) => mates.includes(item.type.id))
          .reduce((n, item) => n + item.count * item.type.admits, 0);
      return inSection <= rules.places;
    });
  }

  private async promosLeft(
    eventId: string,
    promos: Settings['promos'],
    tx: Prisma.TransactionClient | PrismaService = this.prisma,
  ) {
    const limited = promos.filter((promo) => promo.limit !== null);
    if (!limited.length) {
      return {};
    }
    const bookings = await tx.booking.findMany({
      where: {
        eventId,
        OR: [
          { status: 'CONFIRMED' },
          {
            status: { in: [...HOLD_STATUSES] },
            expiresAt: { gt: new Date() },
          },
        ],
      },
      select: { promos: true },
    });
    const used: Record<string, number> = {};
    for (const booking of bookings) {
      for (const promo of this.asPromos(booking.promos)) {
        used[promo.id] = (used[promo.id] ?? 0) + promo.tickets;
      }
    }
    return Object.fromEntries(
      limited.map((promo) => [promo.id, Math.max(0, (promo.limit ?? 0) - (used[promo.id] ?? 0))]),
    );
  }

  private async requireGuest(token: string) {
    const booking = await this.prisma.booking.findUnique({
      where: { tokenHash: hashToken(token) },
      include: {
        items: true,
        tickets: { include: { ticketType: true }, orderBy: { position: 'asc' } },
        event: { include: { venue: true, ticketTypes: true } },
        slot: true,
        payments: { orderBy: { createdAt: 'desc' }, take: 1 },
      },
    });
    if (!booking) {
      throw new NotFoundException('Booking not found');
    }
    return booking;
  }

  private async toGuestOrder(
    booking: Awaited<ReturnType<StoreService['requireGuest']>>,
  ) {
    const expired =
      HOLD_STATUSES.includes(booking.status as (typeof HOLD_STATUSES)[number]) &&
      booking.expiresAt &&
      booking.expiresAt.getTime() <= Date.now();
    const secret = this.config.getOrThrow<string>('TICKET_TOKEN_SECRET');
    const { decryptTicketToken } = await import('../tickets/ticket-token.crypto.js');
    const settings = parseSettings(booking.event.settings);
    const paid = booking.status === 'CONFIRMED';
    const extras = this.asExtras(booking.extras);
    const answers = this.asAnswers(booking.answers);
    const types = booking.items.map((item) => ({
      key: parseRules(
        booking.event.ticketTypes.find((type) => type.id === item.ticketTypeId)?.rules,
      ).key,
      count: item.quantity,
    }));
    const questions = paid ? asked(settings, types, 'after') : [];
    const answered = answers.some((answer) =>
      questions.some((row) => row.q.id === answer.id),
    );
    const startsAt = booking.slot?.startsAt ?? booking.event.startsAt;
    return {
      id: booking.id,
      code: booking.code,
      status: expired
        ? 'expired'
        : booking.status === 'CONFIRMED'
          ? 'paid'
          : booking.status === 'REFUND_DUE'
            ? 'refund_due'
            : booking.status === 'REFUNDED'
              ? 'refunded'
              : booking.status === 'CANCELLED'
                ? 'cancelled'
                : 'pending',
      total: booking.totalMinor,
      holdExpiresAt: booking.expiresAt?.toISOString() ?? new Date().toISOString(),
      provider:
        booking.totalMinor === 0
          ? 'free'
          : this.config.get<string>('PAYMENTS_MODE') === 'razorpay'
            ? 'razorpay'
            : 'test',
      providerOrderId: booking.payments[0]?.providerOrderId ?? null,
      buyer: {
        name: booking.buyerName,
        email: booking.buyerEmail,
        phone: booking.buyerPhone,
      },
      event: {
        id: booking.event.slug,
        title: booking.event.title,
        venue: booking.event.venue.name,
        imageSrc: booking.event.imageId
          ? `/photos/${booking.event.imageId}`
          : booking.event.coverImageUrl,
        imageAlt: booking.event.imageAlt || booking.event.title,
        startsAt: startsAt.toISOString(),
        cancelled: booking.event.status === 'CANCELLED',
      },
      items: booking.items.map((item) => ({
        name: item.name,
        price: item.unitPriceMinor,
        count: item.quantity,
      })),
      extras,
      discount: booking.items.reduce((n, item) => n + item.discountMinor, 0),
      fee: booking.feeMinor,
      gst: Math.max(0, booking.totalMinor - booking.feeMinor - booking.items.reduce((n, item) => n + item.totalMinor, 0) - extras.reduce((n, extra) => n + extra.price * extra.count, 0)),
      tickets: booking.tickets.map((ticket) => ({
        code: ticket.tokenCiphertext
          ? decryptTicketToken(ticket.tokenCiphertext, secret)
          : '',
        name: ticket.ticketType.name,
        position: ticket.position,
      })),
      answers,
      after: {
        link: paid ? settings.link : '',
        done: paid ? settings.done : '',
        formNote: settings.formNote,
        refundDays: settings.refundDays,
        gstin: settings.gstin,
        organizer: settings.organizer,
        notes: paid
          ? [
              ...booking.items.map((item) => ({
                name: item.name,
                note:
                  parseRules(
                    booking.event.ticketTypes.find((type) => type.id === item.ticketTypeId)
                      ?.rules,
                  ).note,
              })),
              ...extras.map((extra) => ({
                name: extra.name,
                note: settings.addons.find((addon) => addon.id === extra.id)?.note ?? '',
              })),
            ].filter((row) => row.note)
          : [],
        questions,
        canAnswer:
          questions.length > 0 &&
          startsAt > new Date() &&
          (settings.canEdit || !answered),
      },
      checkout: booking.payments[0]
        ? {
            key: this.config.getOrThrow<string>('RAZORPAY_KEY_ID'),
            orderId: booking.payments[0].providerOrderId,
          }
        : null,
      paymentsOpen: this.paymentsOpen(),
    };
  }

  private mergeItems(items: { ticketTypeId: string; count: number; amount?: number }[]) {
    const merged = new Map<string, { count: number; amount?: number }>();
    for (const item of items) {
      const current = merged.get(item.ticketTypeId);
      merged.set(item.ticketTypeId, {
        count: (current?.count ?? 0) + item.count,
        amount: item.amount ?? current?.amount,
      });
    }
    return [...merged.entries()].map(([ticketTypeId, value]) => ({
      ticketTypeId,
      count: value.count,
      amount: value.amount,
    }));
  }

  private uuidOrNever(value: string) {
    return /^[0-9a-f-]{36}$/i.test(value)
      ? value
      : '00000000-0000-0000-0000-000000000000';
  }

  private parseIst(value: string) {
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)) {
      return new Date(`${value}:00+05:30`);
    }
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) {
      throw new BadRequestException('Choose a date and time');
    }
    return date;
  }

  private async requireManagedEvent(user: AuthUser, slug: string) {
    const organizerId = await this.organizerIdFor(user);
    const event = await this.prisma.event.findFirst({
      where: {
        organizerId,
        OR: [{ slug }, { id: this.uuidOrNever(slug) }],
      },
      include: {
        slots: true,
        ticketTypes: true,
        venue: true,
        category: true,
      },
    });
    if (!event) {
      throw new NotFoundException('Event not found');
    }
    return event;
  }

  private async ensureCategory(name: string) {
    const slug = slugify(name);
    return this.prisma.eventCategory.upsert({
      where: { slug },
      update: { name: name.trim() },
      create: { name: name.trim(), slug },
    });
  }

  private async ensureVenue(organizerId: string, name: string) {
    const existing = await this.prisma.venue.findFirst({
      where: { organizerId, name: name.trim() },
    });
    if (existing) {
      return existing;
    }
    return this.prisma.venue.create({
      data: {
        organizerId,
        name: name.trim(),
        addressLine1: name.trim(),
        city: 'Hyderabad',
        country: 'IN',
      },
    });
  }

  private async savePhoto(bytes: Uint8Array) {
    if (bytes.length > MAX_PHOTO) {
      throw new BadRequestException('The photo must be smaller than 5 MB.');
    }
    let type: string;
    try {
      type = photoType(bytes);
    } catch (error) {
      throw new BadRequestException(
        error instanceof Error ? error.message : 'Invalid photo',
      );
    }
    const image = await this.prisma.eventImage.create({
      data: { type, bytes: Buffer.from(bytes) },
    });
    return image.id;
  }

  private async audit(actorUserId: string, action: string, resourceId: string, reason = '') {
    await this.prisma.auditLog.create({
      data: {
        actorUserId,
        action,
        resourceType: 'store',
        resourceId,
        ...(reason && { metadata: { reason } }),
      },
    });
  }

  private async freeSlug(title: string, secret = false) {
    const base = slugify(title).slice(0, 60) || 'event';
    if (secret) {
      return `${base}-${randomBytes(8).toString('hex')}`;
    }
    if (!(await this.prisma.event.findUnique({ where: { slug: base } }))) {
      return base;
    }
    return `${base}-${randomBytes(2).toString('hex')}`;
  }

  private assertPrice(price: number) {
    if (price !== 0 && price < 100) {
      throw new BadRequestException('The price must be at least ₹1, or free');
    }
  }

  private asExtras(value: Prisma.JsonValue): Sums['extras'] {
    return Array.isArray(value)
      ? value.flatMap((item) => {
          if (!item || typeof item !== 'object' || Array.isArray(item)) return [];
          const row = item as Record<string, unknown>;
          return typeof row.id === 'string' &&
            typeof row.name === 'string' &&
            typeof row.price === 'number' &&
            typeof row.count === 'number'
            ? [{ id: row.id, name: row.name, price: row.price, count: row.count }]
            : [];
        })
      : [];
  }

  private asAnswers(value: Prisma.JsonValue): Answer[] {
    return Array.isArray(value)
      ? value.flatMap((item) => {
          if (!item || typeof item !== 'object' || Array.isArray(item)) return [];
          const row = item as Record<string, unknown>;
          return typeof row.id === 'string' &&
            typeof row.n === 'number' &&
            typeof row.question === 'string' &&
            typeof row.value === 'string'
            ? [{ id: row.id, n: row.n, question: row.question, value: row.value }]
            : [];
        })
      : [];
  }

  private asPromos(value: Prisma.JsonValue): { id: string; tickets: number }[] {
    return Array.isArray(value)
      ? value.flatMap((item) => {
          if (!item || typeof item !== 'object' || Array.isArray(item)) return [];
          const row = item as Record<string, unknown>;
          return typeof row.id === 'string' && typeof row.tickets === 'number'
            ? [{ id: row.id, tickets: row.tickets }]
            : [];
        })
      : [];
  }

  private readBuilt(input: unknown) {
    const row = input && typeof input === 'object' ? (input as Record<string, unknown>) : {};
    const event = row.event && typeof row.event === 'object' ? (row.event as Record<string, unknown>) : {};
    const tickets = Array.isArray(row.tickets) ? row.tickets : [];
    const startsAt = Array.isArray(row.startsAt)
      ? row.startsAt.filter((item): item is string => typeof item === 'string')
      : [];
    const title = String(event.title ?? '').trim();
    const category = String(event.category ?? '').trim();
    const venue = String(event.venue ?? '').trim();
    const description = String(event.description ?? '').trim();
    const about = String(event.about ?? '').trim();
    const imageAlt = String(event.imageAlt ?? '').trim();
    if (!title || !category || !venue || !description || !about || !imageAlt) {
      throw new BadRequestException('Please check the form.');
    }
    const capacity = Number(row.capacity);
    if (!Number.isInteger(capacity) || capacity < 1 || capacity > 100_000) {
      throw new BadRequestException('Capacity must be from 1 to 100000');
    }
    return {
      id: typeof row.id === 'string' && row.id ? row.id : null,
      liveAt: typeof row.liveAt === 'string' ? row.liveAt : '',
      capacity,
      startsAt,
      settings: row.settings,
      event: {
        title: title.slice(0, 120),
        category: category.slice(0, 60),
        venue: venue.slice(0, 120),
        duration: String(event.duration ?? '').trim().slice(0, 60),
        description: description.slice(0, 300),
        about: about.slice(0, 5000),
        imageAlt: imageAlt.slice(0, 200),
      },
      lists: this.readBuiltLists(row.lists),
      tickets: tickets.map((item) => {
        const ticket = item && typeof item === 'object' ? (item as Record<string, unknown>) : {};
        const info =
          ticket.input && typeof ticket.input === 'object'
            ? (ticket.input as Record<string, unknown>)
            : {};
        const name = String(info.name ?? '').trim();
        const price = Number(info.price);
        const admits = Number(info.admits);
        const quantity =
          info.quantity === null || info.quantity === '' || info.quantity === undefined
            ? null
            : Number(info.quantity);
        if (!name || !Number.isInteger(price) || !Number.isInteger(admits) || admits < 1 || admits > 20) {
          throw new BadRequestException('Please check the tickets.');
        }
        if (quantity !== null && (!Number.isInteger(quantity) || quantity < 0)) {
          throw new BadRequestException('Please check the tickets.');
        }
        return {
          id: typeof ticket.id === 'string' ? ticket.id : null,
          input: {
            name: name.slice(0, 80),
            description: String(info.description ?? '').trim().slice(0, 200),
            price,
            admits,
            quantity,
          },
          rules: parseRules(ticket.rules),
        };
      }),
    };
  }

  private readBuiltLists(value: unknown) {
    const lists = Array.isArray(value) ? value : [];
    if (lists.length > 50) {
      throw new BadRequestException('An event can have 50 guest lists.');
    }
    return lists.map((item) => {
      const row = item && typeof item === 'object' ? (item as Record<string, unknown>) : {};
      const name = String(row.name ?? '').trim();
      const most =
        row.most === null || row.most === undefined || row.most === ''
          ? null
          : Number(row.most);
      if (!name || name.length > 60) {
        throw new BadRequestException('Name of the list is required');
      }
      if (most !== null && (!Number.isInteger(most) || most < 1 || most > 99_999)) {
        throw new BadRequestException('Enter 1 or more, or leave it empty for no limit.');
      }
      const guests = Array.isArray(row.guests) ? row.guests : [];
      if (guests.length > 2000) {
        throw new BadRequestException(
          'A list can have 2,000 guests. Start another one.',
        );
      }
      return { name, most, guests: guests.map((guest) => this.readListed(guest)) };
    });
  }
}
