import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { Prisma } from '../generated/prisma/client.js';
import { hashToken } from '../auth/crypto/token-hash.js';
import { encryptTicketToken } from '../tickets/ticket-token.crypto.js';
import { PasswordService } from '../auth/password.service.js';
import type { AuthUser } from '../auth/types/auth-user.js';
import { slugify } from '../common/slug.js';
import { assertGst, assertPrice, assertTotal, isDay } from './checks.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { BookingMailService } from '../mail/booking-mail.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { AUTOMATIC_REFUND, PaymentsService } from '../payments/payments.service.js';
import { StoreAccess } from './access.js';
import { fits, leftOf, takesPlaces, ticketsIn, usageOf, type Usage } from './capacity.js';
import {
  bookingCode,
  MAX_HOLDS_PER_IP,
  MAX_PHOTO,
  MAX_TICKETS,
  photoType,
} from './codes.js';
import type { GuestOrderDto } from './dto/guest-order.dto.js';
import type {
  ManageEventDto,
  ManageFormDto,
  ManageSlotDto,
  ManageTicketDto,
} from './dto/manage.dto.js';
import {
  asked,
  indiaNow,
  isLive,
  parseRules,
  parseSettings,
  passFor,
  priceCart,
  FEE,
  NO_FEE,
  type FeeRate,
  publicSettings,
  readAnswers,
  saleState,
  type Answer,
  type Chosen,
  type Settings,
} from './offer.js';

const PAID_BY = ['cash', 'upi', 'bank', 'cheque'];
const SAME_TICKET = 'Two tickets of an event can\'t have the same name.';
const PHONE_LIST = 'Phone bookings';
/** What a held booking needs to say which tickets it has and how it was paid. */
const HELD = { items: true, slot: { select: { startsAt: true } }, payments: { orderBy: { createdAt: 'desc' }, take: 1 } } as const satisfies Prisma.BookingInclude;
type HeldBooking = Prisma.BookingGetPayload<{ include: typeof HELD }>;
/** Refunds that will finish without anyone's help. One nobody retries is left out, so it never hides money still owed. */
const REFUND_ON_WAY = {
  where: { OR: [{ status: 'PROCESSING' }, { status: 'PENDING', reason: AUTOMATIC_REFUND }] },
  select: { amountMinor: true },
} as const satisfies Prisma.Booking$refundsArgs;
const DAY = 86_400_000;
const HOLD_STATUSES = ['RESERVED', 'PAYMENT_PENDING', 'PAYMENT_FAILED'] as const;

function samePass(given: string, expected: string) {
  const left = Buffer.from(given);
  const right = Buffer.from(expected);
  return left.length === right.length && left.length > 0 && timingSafeEqual(left, right);
}

/** Changes whenever the event, one of its dates or one of its tickets does. */
function versionOf(event: { updatedAt: Date; slots: { updatedAt: Date }[]; ticketTypes: { updatedAt: Date }[] }) {
  const rows = [event, ...event.slots, ...event.ticketTypes];
  return `${Math.max(...rows.map((row) => row.updatedAt.getTime()))}.${event.slots.length}.${event.ticketTypes.length}`;
}

const assertSame = (version: string | undefined, event: Parameters<typeof versionOf>[0]) => {
  if (version && version !== versionOf(event)) {
    throw new ConflictException(
      'Someone else changed this event after you opened it. Nothing of yours was sent. Open the event again to see their changes, then make yours.',
    );
  }
};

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
export class StoreService extends StoreAccess {
  private readonly logger = new Logger(StoreService.name);

  /** REFUND_ON_WAY in SQL, for a refund called `r`. */
  static refundOnWay(r: string) {
    const at = (column: string) => Prisma.raw(`${r}.${column}`);
    return Prisma.sql`(${at('status')} = 'PROCESSING' OR (${at('status')} = 'PENDING' AND ${at('reason')} = ${AUTOMATIC_REFUND}))`;
  }

  constructor(
    protected readonly prisma: PrismaService,
    private readonly payments: PaymentsService,
    private readonly passwords: PasswordService,
    private readonly config: ConfigService,
    private readonly mail: BookingMailService,
    private readonly notifications: NotificationsService,
  ) {
    super();
  }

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

  /** A published event a guest may see, for joining its waitlist. */
  async openEventFor(idOrSlug: string, pass: string) {
    const event = await this.prisma.event.findFirst({
      where: { status: 'PUBLISHED', organizer: { status: 'ACTIVE' }, OR: [{ id: this.uuidOrNever(idOrSlug) }, { slug: idOrSlug }] },
      include: { slots: { where: { startsAt: { gt: new Date() } } }, ticketTypes: true, venue: true },
    });
    if (!event || !isLive(event.goesLiveAt)) throw new NotFoundException('Event not found');
    const settings = parseSettings(event.settings);
    if (settings.access === 'password' && !samePass(pass, passFor(settings.password))) {
      throw new BadRequestException('Enter the event password first.');
    }
    return event;
  }

  /** What is left of one date: places for people, and how many of each ticket. The same sums as `ticketsLeft` on the booking site. */
  async freePlaces(slot: { id: string; capacity: number }, types: TicketRow[], tx: Prisma.TransactionClient | PrismaService = this.prisma, known?: Usage) {
    const usage = known ?? (await this.slotUsage(slot.id, tx));
    const left = leftOf(usage, slot.capacity, types);
    const of = (id: string) => {
      const type = types.find((row) => row.id === id);
      if (!type) return 0;
      return Math.max(0, Math.min(left.tickets(id), Math.floor(Math.min(left.people, left.section(id).people) / type.admits)));
    };
    return { people: Math.max(0, left.people), of };
  }

  /** Tickets with places free that go to people on the waitlist first. Someone who wants more than is left keeps nobody else out. */
  async keptForWaitlist(slot: { id: string; capacity: number }, types: TicketRow[], settings: Settings, tx: Prisma.TransactionClient | PrismaService = this.prisma, known?: Usage): Promise<string[]> {
    const { waitlist } = settings;
    if (!waitlist.open) return [];
    const line = await tx.waitlistEntry.findMany({ where: { slotId: slot.id, offeredAt: null, removedAt: null }, select: { ticketTypeId: true, quantity: true } });
    if (!line.length) return [];
    const free = await this.freePlaces(slot, types, tx, known);
    const next = line.filter((row) => free.of(row.ticketTypeId) >= row.quantity).map((row) => row.ticketTypeId);
    return waitlist.on ? [...new Set(next)] : next.length ? types.map((type) => type.id) : [];
  }

  async landingFeed() {
    const events = await this.prisma.event.findMany({
      where: {
        status: 'PUBLISHED',
        organizer: { status: 'ACTIVE' },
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
    const shown = events.filter((event) => parseSettings(event.settings).access === 'public');
    const toCome = (slot: { startsAt: Date }) => slot.startsAt.getTime() > Date.now();
    const used = await usageOf(this.prisma, shown.flatMap((event) => event.slots.filter(toCome).map((slot) => slot.id)));
    return shown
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
        // Every date still to come is full.
        soldOut:
          event.slots.some(toCome) &&
          event.slots.filter(toCome).every((slot) => used(slot.id).peoplePaid + used(slot.id).peopleHeld >= slot.capacity),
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
        organizer: { status: 'ACTIVE' },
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
        organizer: { status: 'ACTIVE' },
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
      promo: { ...promo, limit: left[promo.id] ?? null }, // what is left of it, so the page prices as we do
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
        include: { event: { include: { ticketTypes: true, organizer: { select: { status: true } } } } },
      });
      if (
        !slot ||
        slot.event.organizer.status !== 'ACTIVE' ||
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
        this.fee(),
      );
      if (sums.total > 0 && sums.total < 100) {
        throw new BadRequestException(
          'The smallest payment is ₹1. Please add a little more.',
        );
      }
      assertTotal(sums.total, sums.lines.map((line, i) => ({ price: line.price, count: lines[i].count })));
      if (
        !fits(
          await this.slotUsage(slot.id, tx),
          slot.capacity,
          slot.event.ticketTypes,
          lines.map((line) => ({ id: line.type.id, count: line.count, admits: line.type.admits })),
          sums.extras,
          settings.addons,
        )
      ) {
        throw new ConflictException(
          "Sorry, there aren't enough tickets left. Please choose fewer, or another date.",
        );
      }
      const kept = await this.keptForWaitlist(slot, slot.event.ticketTypes, settings, tx);
      if (lines.some((line) => kept.includes(line.type.id))) {
        throw new ConflictException('These tickets go to people on the waitlist first. You can join it too.');
      }
      const promos = [...new Set(sums.lines.map((line) => line.promo).filter(Boolean))].map(
        (id) => ({
          id,
          // As it was called when they booked, as an offer can be renamed or deleted later.
          name: settings.promos.find((promo) => promo.id === id)?.name ?? '',
          tickets: lines.reduce(
            (n, _line, i) => n + (sums.lines[i].promo === id ? sums.lines[i].covers : 0),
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
          gstMinor: sums.gst,
          tokenCiphertext: this.sealed(token),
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
          wantsNews: dto.buyer.news,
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

  /** A free place offered from the waitlist, taken by the guest. */
  async takeFreeOrder(token: string) {
    const booking = await this.requireGuest(token);
    if (booking.status !== 'CONFIRMED') {
      const open = HOLD_STATUSES.includes(booking.status as (typeof HOLD_STATUSES)[number]) && (!booking.expiresAt || booking.expiresAt.getTime() > Date.now());
      if (!open) throw new ConflictException('These tickets are no longer held for you.');
      await this.payments.confirmGuestFree(booking.id);
    }
    return this.getGuestOrder(token);
  }

  /** Until when a guest can ask for their money back. Null when they can't. */
  private refundUntil(booking: { status: string; totalMinor: number; slot: { startsAt: Date } | null; event: { startsAt: Date; settings: Prisma.JsonValue }; tickets: { checkedInAt: Date | null }[] }) {
    const { refundDays } = parseSettings(booking.event.settings);
    if (booking.status !== 'CONFIRMED' || booking.totalMinor === 0 || typeof refundDays !== 'number') return null;
    if (booking.tickets.some((ticket) => ticket.checkedInAt)) return null;
    const until = new Date((booking.slot?.startsAt ?? booking.event.startsAt).getTime() - refundDays * DAY);
    return until.getTime() > Date.now() ? until : null;
  }

  /** The guest asks for their money back. The team decides, so nothing about the booking changes yet. */
  async askRefund(token: string, note: string) {
    const booking = await this.requireGuest(token);
    if (!booking.refundAskedAt) {
      if (!this.refundUntil(booking)) throw new BadRequestException('This booking can no longer be refunded.');
      await this.prisma.booking.updateMany({
        where: { id: booking.id, status: 'CONFIRMED', refundAskedAt: null },
        data: { refundAskedAt: new Date(), refundNote: note.trim() },
      });
    }
    return this.getGuestOrder(token);
  }

  /** The guest's link, kept so that emails can carry it. */
  private sealed(token: string) {
    return encryptTicketToken(token, this.config.getOrThrow<string>('TICKET_TOKEN_SECRET'));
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

  /** Who is signed in, what they may not do, and the booking fee their pages price with. */
  async me(user: AuthUser) {
    return {
      id: user.id,
      email: user.email,
      name: `${user.firstName} ${user.lastName}`.trim(),
      role: this.staffRole(user),
      blocked: this.staffRole(user) === 'organizer' ? await this.blockedPowers(user) : [],
      fee: this.fee(),
    };
  }

  /** The booking fee and the GST on it, both in percent. */
  private fee(): FeeRate {
    return {
      percent: this.config.get<number>('BOOKING_FEE_PERCENT') ?? FEE.percent,
      gst: this.config.get<number>('BOOKING_FEE_GST_PERCENT') ?? FEE.gst,
    };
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
      include: { slots: true },
      orderBy: { createdAt: 'desc' },
    });
    const sums = await this.prisma.$queryRaw<{ id: string; sold: number; revenue: number; due: number }[]>`
      SELECT b.event_id AS id,
        coalesce(sum((SELECT sum(i.quantity * i.admits) FROM booking_items i WHERE i.booking_id = b.id)) FILTER (WHERE b.status = 'CONFIRMED'), 0)::int AS sold,
        coalesce(sum(b.total_minor - b.fee_minor) FILTER (WHERE b.status = 'CONFIRMED'), 0)::float8 AS revenue,
        (count(*) FILTER (WHERE b.status = 'REFUND_DUE' AND NOT EXISTS (
          SELECT 1 FROM refunds r WHERE r.booking_id = b.id AND r.amount_minor >= b.total_minor AND ${StoreService.refundOnWay('r')})))::int AS due
      FROM bookings b JOIN events e ON e.id = b.event_id
      WHERE e.organizer_id = ${organizerId}::uuid AND b.status IN ('CONFIRMED', 'REFUND_DUE')
      GROUP BY b.event_id`;
    const of = new Map(sums.map((row) => [row.id, row]));
    return events.map((event) => {
      const future = event.slots
        .filter((slot) => slot.startsAt.getTime() > Date.now())
        .sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime());
      const settings = parseSettings(event.settings);
      return {
        id: event.slug,
        title: event.title,
        status: this.uiStatus(event.status),
        everLive: event.publishedAt !== null,
        nextDate: future[0]?.startsAt ?? null,
        goesLiveAt:
          event.goesLiveAt && event.goesLiveAt.getTime() > Date.now()
            ? event.goesLiveAt
            : null,
        organizer: settings.organizer,
        capacity: event.slots.reduce((n, slot) => n + slot.capacity, 0),
        sold: of.get(event.id)?.sold ?? 0,
        revenue: of.get(event.id)?.revenue ?? 0,
        refundsDue: of.get(event.id)?.due ?? 0,
      };
    });
  }

  async getManaged(user: AuthUser, slug: string) {
    this.requireOrganizer(user);
    const event = await this.requireManagedEvent(user, slug);
    const slots = [];
    const ids = event.slots.map((slot) => slot.id);
    const used = await usageOf(this.prisma, ids);
    const come = await ticketsIn(this.prisma, ids);
    for (const slot of event.slots.sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime())) {
      const usage = used(slot.id);
      slots.push({
        id: slot.id,
        startsAt: slot.startsAt,
        capacity: slot.capacity,
        sold: usage.peoplePaid,
        arrived: come(slot.id).arrived,
        held: usage.peopleHeld,
        revenue: usage.revenue,
      });
    }
    const ticketTypes = [];
    const sales = await this.prisma.bookingItem.groupBy({
      by: ['ticketTypeId'],
      where: { ticketTypeId: { in: event.ticketTypes.map((type) => type.id) }, booking: { status: 'CONFIRMED' } },
      _sum: { quantity: true, totalMinor: true },
    });
    // As `usedTicket` decides it: a checkout that ended without a payment doesn't keep a ticket from being deleted.
    const inUse = await this.prisma.bookingItem.findMany({
      where: {
        ticketTypeId: { in: event.ticketTypes.map((type) => type.id) },
        NOT: {
          booking: {
            confirmedAt: null,
            payments: { none: { status: { in: ['CAPTURED', 'PARTIALLY_REFUNDED', 'REFUNDED'] } } },
            OR: [{ status: { in: ['CANCELLED', 'EXPIRED'] } }, { status: { in: [...HOLD_STATUSES] }, expiresAt: { lte: new Date() } }],
          },
        },
      },
      distinct: ['ticketTypeId'],
      select: { ticketTypeId: true },
    });
    for (const type of event.ticketTypes) {
      const sold = sales.find((row) => row.ticketTypeId === type.id);
      ticketTypes.push({
        id: type.id,
        name: type.name,
        description: type.description ?? '',
        price: type.priceMinor,
        admits: type.admits,
        quantity: type.quantity,
        rules: parseRules(type.rules),
        sold: sold?._sum.quantity ?? 0,
        revenue: sold?._sum.totalMinor ?? 0,
        used: inUse.some((row) => row.ticketTypeId === type.id),
      });
    }
    return {
      id: event.slug,
      title: event.title,
      status: this.uiStatus(event.status),
      everLive: event.publishedAt !== null,
      version: versionOf(event),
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
      assertSame(dto.version, event);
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
    if (new Set(built.tickets.map((ticket) => ticket.input.name.toLowerCase())).size < built.tickets.length) {
      throw new BadRequestException(SAME_TICKET);
    }
    const goesLiveAt = built.liveAt ? this.parseIst(built.liveAt) : null;
    slots.sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime());
    const first = slots[0];
    if (goesLiveAt && goesLiveAt >= slots.at(-1)!.startsAt) {
      throw new BadRequestException('Publish before the event starts.');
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
    assertGst(settings.gstin, Number((built.settings as { gstRate?: unknown } | undefined)?.gstRate));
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
    const saved = await this.prisma.$transaction(async (tx) => {
      if (existing) {
        await tx.$queryRaw`SELECT id FROM event_slots WHERE event_id = ${existing.id}::uuid ORDER BY id FOR UPDATE`;
        const now = await tx.event.findUniqueOrThrow({ where: { id: existing.id }, include: { slots: true, ticketTypes: true } });
        assertSame(built.version, now);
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
      // All the dates at once: an event can have 100 of them.
      const gone = (
        await tx.eventSlot.findMany({
          where: { eventId: event.id, startsAt: { gt: new Date(), notIn: keepStarts } },
          select: { id: true },
        })
      ).map((slot) => slot.id);
      if (gone.length) {
        if (await this.usedSlots(tx, gone)) {
          throw new ConflictException(
            'A date or start time you changed has bookings, so it has to stay. Put it back as it was, then send the changes.',
          );
        }
        await tx.eventSlot.deleteMany({ where: { id: { in: gone } } });
      }
      await tx.eventSlot.updateMany({
        where: { eventId: event.id, startsAt: { in: keepStarts } },
        data: { capacity: built.capacity },
      });
      await tx.eventSlot.createMany({
        data: slots.map((slot) => ({ ...slot, eventId: event.id })),
        skipDuplicates: true,
      });
      const { most, sold: soldMost } = existing ? await this.busiest(tx, event.id) : { most: 0, sold: {} as Record<string, number> };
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
        if (await this.usedTicket(tx, type.id)) {
          throw new ConflictException(
            'A ticket you removed has bookings, so it has to stay. Put it back as it was, then send the changes.',
          );
        }
        await tx.ticketInventory.deleteMany({ where: { ticketTypeId: type.id } });
        await tx.ticketType.delete({ where: { id: type.id } });
      }
      // Names are unique in an event, so tickets that swap names let go of the old ones first.
      for (const [position, id] of keep.entries()) {
        if (id && before.find((row) => row.id === id)?.name !== built.tickets[position].input.name) {
          await tx.ticketType.update({ where: { id }, data: { name: id } });
        }
      }
      const ids: string[] = [];
      for (const [position, ticket] of built.tickets.entries()) {
        assertPrice(ticket.input.price);
        this.assertRules(ticket.rules);
        const was = keep[position];
        if (was) this.assertQuantity(ticket.input, soldMost[was]);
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
      const now = await tx.event.findUniqueOrThrow({ where: { id: event.id }, include: { slots: true, ticketTypes: true } });
      return { tickets: ids, version: versionOf(now) };
    }, { timeout: 20_000 });
    if (photo && existing?.imageId && imageId !== existing.imageId) {
      await this.prisma.eventImage.delete({ where: { id: existing.imageId } }).catch(() => undefined);
    }
    await this.audit(user.id, existing ? 'event.update' : 'event.create', slug);
    return { id: slug, ...saved };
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
    const first = event.slots
      .filter((slot) => slot.startsAt.getTime() > Date.now())
      .sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime())[0];
    await this.prisma.event.update({
      where: { id: event.id },
      data: {
        status: 'PUBLISHED',
        updatedAt: event.updatedAt, // on or off sale, it is still the same event to whoever is editing it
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
      data: { status: 'UNPUBLISHED', updatedAt: event.updatedAt },
    });
    await this.audit(user.id, 'event.unpublish', event.id);
  }

  async cancelEvent(user: AuthUser, slug: string) {
    this.requireOrganizer(user);
    await this.requirePower(user, 'cancel');
    const event = await this.requireManagedEvent(user, slug);
    await this.callOff(event.id);
    await this.audit(user.id, 'event.cancel', event.id);
  }

  /** Calls an event off: holds end, tickets stop, paid guests are owed their money, and everyone is told. Admins come here too. */
  async callOff(eventId: string) {
    const last = await this.prisma.eventSlot.findFirst({ where: { eventId }, orderBy: { startsAt: 'desc' }, select: { startsAt: true } });
    if (last && last.startsAt.getTime() < Date.now() - DAY) {
      throw new BadRequestException("This event is over, so it can't be cancelled. Refund single bookings instead.");
    }
    const cancelled = await this.prisma.$transaction(async (tx) => {
      await tx.event.update({
        where: { id: eventId },
        data: { status: 'CANCELLED' },
      });
      // Those still paying first. One who has just paid is then found below, with the rest.
      await tx.booking.updateMany({
        where: { eventId, slotId: { not: null }, status: { in: [...HOLD_STATUSES] } },
        data: { status: 'CANCELLED', cancelledAt: new Date() },
      });
      const paid = await tx.booking.updateManyAndReturn({
        where: { eventId, status: 'CONFIRMED', totalMinor: { gt: 0 } },
        data: { status: 'REFUND_DUE' },
      });
      const free = await tx.booking.updateManyAndReturn({
        where: { eventId, status: 'CONFIRMED', totalMinor: 0 },
        data: { status: 'CANCELLED', cancelledAt: new Date() },
      });
      await tx.ticket.updateMany({
        where: { eventId, status: { in: ['VALID', 'CHECKED_IN'] } },
        data: { status: 'CANCELLED' },
      });
      return [...paid, ...free];
    });
    await Promise.all(cancelled.map((booking) => this.tell(booking, 'booking.cancelled', { wholeEvent: true })));
  }

  async addSlot(user: AuthUser, slug: string, dto: ManageSlotDto) {
    this.requireOrganizer(user);
    const event = await this.requireManagedEvent(user, slug);
    const startsAt = this.parseIst(dto.startsAt);
    if (startsAt.getTime() <= Date.now()) {
      throw new BadRequestException('Choose a date and time still to come');
    }
    await this.unlessTaken(
      this.prisma.eventSlot.create({
        data: { eventId: event.id, startsAt, capacity: dto.capacity },
      }),
      'This event already has that date and time.',
    );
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
      await tx.$queryRaw`SELECT id FROM event_slots WHERE id = ${slotId}::uuid FOR UPDATE`;
      if (await this.usedSlots(tx, [slotId])) {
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
    assertPrice(dto.price);
    const event = await this.requireManagedEvent(user, slug);
    this.assertRules(parseRules(dto.rules));
    if (event.ticketTypes.some((row) => row.name.toLowerCase() === dto.name.toLowerCase())) {
      throw new ConflictException(SAME_TICKET);
    }
    const type = await this.unlessTaken(
      this.prisma.ticketType.create({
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
      }),
      SAME_TICKET,
    );
    await this.prisma.ticketInventory.create({
      data: {
        ticketTypeId: type.id,
        totalQuantity: dto.quantity ?? 100_000,
      },
    });
    await this.startGst(event.organizerId, event.id, type.id);
  }

  /**
   * An event keeps the GST it was published with. Once a ticket on sale is set to charge it, the event takes it on
   * from Settings, and its other tickets stay as guests see them now until someone switches them on too.
   */
  private async startGst(organizerId: string, eventId: string, ticketTypeId: string) {
    const type = await this.prisma.ticketType.findUniqueOrThrow({ where: { id: ticketTypeId }, include: { event: { select: { settings: true } } } });
    if (!type.priceMinor && !parseRules(type.rules).donation) return;
    if (!parseRules(type.rules).gst || parseSettings(type.event.settings).gstRate > 0) return;
    const saved = await this.prisma.organizerSettings.findUnique({ where: { organizerId } });
    const tax = (saved?.data as { tax?: { on?: boolean; gstin?: string; rate?: string; mode?: string; exempt?: boolean } } | null)?.tax;
    if (!tax?.on) return;
    const gst = JSON.stringify({
      gstin: (tax.gstin ?? '').replace(/\s/g, '').toUpperCase(),
      gstRate: Number(tax.rate), gstMode: tax.mode === 'include' ? 'include' : 'add', gstExempt: tax.exempt === true,
    });
    await this.prisma.$transaction([
      this.prisma.$executeRaw`UPDATE ticket_types SET rules = rules || '{"gst": false}'::jsonb WHERE event_id = ${eventId}::uuid AND id <> ${ticketTypeId}::uuid`,
      this.prisma.$executeRaw`UPDATE events SET settings = settings || ${gst}::jsonb, updated_at = now() WHERE id = ${eventId}::uuid`,
    ]);
  }

  async updateTicket(user: AuthUser, ticketTypeId: string, dto: ManageTicketDto) {
    this.requireOrganizer(user);
    assertPrice(dto.price);
    const type = await this.prisma.ticketType.findFirst({
      where: { id: ticketTypeId, event: { organizerId: await this.organizerIdFor(user) } },
      include: { event: { select: { ticketTypes: { select: { id: true, name: true } } } } },
    });
    if (!type) {
      throw new NotFoundException('Ticket type not found');
    }
    if (dto.rules) this.assertRules(parseRules(dto.rules));
    if (type.event.ticketTypes.some((row) => row.id !== type.id && row.name.toLowerCase() === dto.name.toLowerCase())) {
      throw new ConflictException(SAME_TICKET);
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
    await this.unlessTaken(
      this.prisma.$transaction(async (tx) => {
        // Guests hold tickets with the date locked, so nobody can take one between the count and the change.
        await tx.$queryRaw`SELECT id FROM event_slots WHERE event_id = ${type.eventId}::uuid ORDER BY id FOR UPDATE`;
        this.assertQuantity(dto, (await this.busiest(tx, type.eventId)).sold[type.id]);
        await tx.ticketType.update({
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
      }),
      SAME_TICKET,
    );
    if (inventory) {
      await this.prisma.ticketInventory.update({
        where: { ticketTypeId },
        data: { totalQuantity: total },
      });
    }
    await this.startGst(await this.organizerIdFor(user), type.eventId, type.id);
  }

  async deleteTicket(user: AuthUser, ticketTypeId: string) {
    this.requireOrganizer(user);
    const type = await this.prisma.ticketType.findFirst({
      where: { id: ticketTypeId, event: { organizerId: await this.organizerIdFor(user) } },
    });
    if (!type) {
      throw new NotFoundException('Ticket type not found');
    }
    await this.prisma.$transaction(async (tx) => {
      // Dates, then the event: the order everything else locks them in.
      await tx.$queryRaw`SELECT id FROM event_slots WHERE event_id = ${type.eventId}::uuid ORDER BY id FOR UPDATE`;
      await tx.$queryRaw`SELECT id FROM events WHERE id = ${type.eventId}::uuid FOR UPDATE`;
      if (await this.usedTicket(tx, ticketTypeId)) {
        throw new ConflictException("This has bookings, so it can't be deleted.");
      }
      await tx.ticketInventory.deleteMany({ where: { ticketTypeId } });
      await tx.ticketType.delete({ where: { id: ticketTypeId } });
      const event = await tx.event.findUniqueOrThrow({
        where: { id: type.eventId },
        select: { status: true, _count: { select: { ticketTypes: true } } },
      });
      if (event.status === 'PUBLISHED' && event._count.ticketTypes === 0) {
        throw new BadRequestException(
          'A published event needs at least one ticket. Add another first, or take the event off sale.',
        );
      }
    });
  }

  /**
   * Bookings that ended without a payment let go of their date or ticket, so it can be deleted.
   * The booking and its payment stay: money that still arrives has to find them, and is then sent back.
   */
  private async letGo(tx: Prisma.TransactionClient, of: Prisma.BookingWhereInput) {
    const unpaid = {
      ...of,
      confirmedAt: null,
      payments: { none: { status: { in: ['CAPTURED', 'PARTIALLY_REFUNDED', 'REFUNDED'] } } },
      OR: [
        { status: { in: ['CANCELLED', 'EXPIRED'] } },
        { status: { in: [...HOLD_STATUSES] }, expiresAt: { lte: new Date() } },
      ],
    } satisfies Prisma.BookingWhereInput;
    const rows = await tx.booking.updateManyAndReturn({
      where: unpaid,
      data: { status: 'CANCELLED', cancelledAt: new Date() },
      select: { id: true },
    });
    return rows.map((row) => row.id);
  }

  /** Whether any of these dates has a booking, or someone from a guest list who came. The dates are locked. */
  private async usedSlots(tx: Prisma.TransactionClient, ids: string[]) {
    const slotId = { in: ids };
    const free = await this.letGo(tx, { slotId });
    await tx.booking.updateMany({ where: { id: { in: free } }, data: { slotId: null } });
    return (await tx.booking.count({ where: { slotId } })) + (await tx.listEntry.count({ where: { slotId } })) > 0;
  }

  /** Whether a ticket has a booking. The event's dates are locked. */
  private async usedTicket(tx: Prisma.TransactionClient, ticketTypeId: string) {
    const free = await this.letGo(tx, { items: { some: { ticketTypeId } } });
    await tx.bookingItem.deleteMany({ where: { ticketTypeId, bookingId: { in: free } } });
    return (await tx.bookingItem.count({ where: { ticketTypeId } })) > 0;
  }

  /** What is sold or held on the fullest date to come: in people, and of each ticket. */
  private async busiest(tx: Prisma.TransactionClient, eventId: string) {
    const rows = await tx.$queryRaw<{ slot: string; type: string; people: number; count: number }[]>`
      SELECT b.slot_id::text AS slot, i.ticket_type_id::text AS type, sum(i.quantity * i.admits)::int AS people, sum(i.quantity)::int AS count
      FROM bookings b JOIN booking_items i ON i.booking_id = b.id JOIN event_slots s ON s.id = b.slot_id
      WHERE b.event_id = ${eventId}::uuid AND s.starts_at > now()
        AND (b.status = 'CONFIRMED' OR (b.status::text IN (${Prisma.join([...HOLD_STATUSES])}) AND b.expires_at > now()))
      GROUP BY 1, 2`;
    const people: Record<string, number> = {};
    const sold: Record<string, number> = {};
    for (const row of rows) {
      people[row.slot] = (people[row.slot] ?? 0) + row.people;
      sold[row.type] = Math.max(sold[row.type] ?? 0, row.count);
    }
    return { most: Math.max(0, ...Object.values(people)), sold };
  }

  private assertQuantity(ticket: { name: string; quantity?: number | null }, sold = 0) {
    if (ticket.quantity != null && ticket.quantity < sold) {
      throw new ConflictException(`${sold} of ${ticket.name} are already sold or being paid for. Set a higher quantity.`);
    }
  }

  private assertRules(rules: { min: number; max: number }) {
    if (rules.min > rules.max) {
      throw new BadRequestException("The fewest tickets in a booking can't be more than the most.");
    }
  }

  async listBookings(user: AuthUser, slug: string, search = '') {
    this.requireOrganizer(user);
    const event = await this.requireManagedEvent(user, slug);
    const q = search.trim().toLowerCase();
    const rows = await this.bookingRows({ eventId: event.id });
    return rows.filter((row) =>
      [row.code, row.name, row.email, row.phone].join(' ').toLowerCase().includes(q),
    );
  }

  /** Every booking of every event this person runs, newest first. */
  // Only for the download: pages ask InsightsService for the part they show.
  async listAllBookings(user: AuthUser) {
    this.requireOrganizer(user);
    await this.requirePower(user, 'export');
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
      await this.prisma.customerNote.upsert({ where: { organizerId_customer: key }, create: { ...key, note }, update: { note } });
    } else {
      await this.prisma.customerNote.deleteMany({ where: { ...key, labels: { isEmpty: true } } });
      await this.prisma.customerNote.updateMany({ where: key, data: { note } }); // their labels stay
    }
    await this.audit(user.id, 'customer.note', bookingId);
  }

  async saveCustomerLabels(user: AuthUser, bookingId: string, given: string[]) {
    const key = await this.customerKey(user, bookingId);
    // One label however it was typed: "vip" and "VIP" are the same, as it was first written.
    const saved = await this.prisma.$queryRaw<{ label: string }[]>`SELECT DISTINCT unnest(labels) AS label FROM customer_notes WHERE organizer_id = ${key.organizerId}::uuid ORDER BY 1`;
    const known = new Map(saved.map(({ label }) => [label.toLowerCase(), label]));
    const labels = [...new Map(given.map((label) => label.trim().replace(/\s+/g, ' ')).filter(Boolean).map((label) => [label.toLowerCase(), known.get(label.toLowerCase()) ?? label])).values()];
    await this.prisma.customerNote.upsert({ where: { organizerId_customer: key }, create: { ...key, note: '', labels }, update: { labels } });
    await this.audit(user.id, 'customer.labels', bookingId);
  }

  /** They asked the team not to send news and offers any more. */
  async stopNews(user: AuthUser, bookingId: string) {
    const { organizerId, customer } = await this.customerKey(user, bookingId);
    await this.prisma.$executeRaw`UPDATE bookings b SET wants_news = false FROM events e
      WHERE e.id = b.event_id AND e.organizer_id = ${organizerId}::uuid AND coalesce(nullif(lower(b.buyer_email), ''), nullif(b.buyer_phone, ''), b.id::text) = ${customer}`;
    await this.audit(user.id, 'customer.news_stopped', bookingId);
  }

  /** Who a booking belongs to: the same rule as `guestBook` in the organizer app. */
  async customerKey(user: AuthUser, bookingId: string) {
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

  /** Whether all of the money is already on its way back, with nothing left for the team to send. */
  private refunding(row: { totalMinor: number; refunds?: { amountMinor: number }[] }) {
    return (row.refunds ?? []).some((refund) => refund.amountMinor >= row.totalMinor);
  }

  /** `unfinished`: the caller picked checkouts nobody paid for, which are never shown otherwise. */
  async bookingRows(where: Prisma.BookingWhereInput, unfinished = false) {
    const rows = await this.prisma.booking.findMany({
      where: {
        ...where,
        ...(!unfinished && {
          OR: [
            { status: { in: ['CONFIRMED', 'REFUND_DUE', 'REFUNDED'] } },
            { status: 'CANCELLED', confirmedAt: { not: null } }, // a free booking called off, not a hold given up
          ],
        }),
      },
      include: {
        event: { select: { slug: true, title: true, status: true, startsAt: true, settings: true } },
        items: true,
        slot: true,
        tickets: { orderBy: { position: 'asc' } },
        payments: { orderBy: { createdAt: 'desc' }, take: 1 },
        refunds: REFUND_ON_WAY,
      },
    });
    // The newest tickets email of each booking. A send takes seconds, and its retries under a minute.
    const mails = await this.prisma.$queryRaw<{ id: string; unsent: boolean }[]>`
      SELECT DISTINCT ON (payload->>'bookingId') payload->>'bookingId' AS id,
        status <> 'SENT' AND created_at < now() - interval '2 minutes' AS unsent
      FROM notifications
      WHERE type = 'tickets.delivered' AND payload->>'bookingId' = ANY(${rows.map((row) => row.id)})
      ORDER BY payload->>'bookingId', created_at DESC
    `;
    const unsent = new Set(mails.filter((mail) => mail.unsent).map((mail) => mail.id));
    const doors = [...new Set(rows.flatMap((row) => row.tickets.flatMap((ticket) => ticket.checkedInBy ?? [])))];
    const names = new Map(
      doors.length
        ? (await this.prisma.user.findMany({ where: { id: { in: doors } }, select: { id: true, firstName: true, lastName: true } })).map(
            (user) => [user.id, `${user.firstName} ${user.lastName}`.trim()],
          )
        : [],
    );
    const site = unfinished ? this.customerSite() : '';
    const list = rows.map((row) => ({
      event: row.event.title,
      eventId: row.event.slug,
      id: row.id,
      code: row.code ?? '',
      status: unfinished
        ? 'unfinished'
        : row.status === 'CONFIRMED'
          ? 'paid'
          : row.status === 'REFUND_DUE'
            ? 'refund_due'
            : row.status === 'CANCELLED'
              ? 'cancelled'
              : 'refunded',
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
      arrivals: row.tickets.flatMap((ticket) =>
        ticket.checkedInAt
          ? [{
              ticket: row.items.find((item) => item.id === ticket.bookingItemId)?.name || 'Ticket',
              position: ticket.position,
              at: ticket.checkedInAt,
              by: names.get(ticket.checkedInBy ?? '') ?? '',
            }]
          : [],
      ),
      startsAt: row.slot?.startsAt ?? row.event.startsAt,
      // Paid too late, or for a cancelled event: never confirmed, but the money did arrive.
      paidAt: row.confirmedAt ?? row.payments[0]?.paidAt ?? row.createdAt,
      refunding: row.status === 'REFUND_DUE' && this.refunding(row),
      ticketsUnsent: row.status === 'CONFIRMED' && unsent.has(row.id),
      tickets: row.items
        .map((item) => `${item.name || 'Ticket'} × ${item.quantity}`)
        .join(', '),
      paymentId: unfinished ? '' : (row.payments[0]?.providerPaymentId ?? ''),
      paidBy: unfinished ? '' : this.paidBy(row.totalMinor, row.payments[0]),
      // Where they can still book it, for a reminder. Empty once it can't be.
      bookUrl:
        unfinished && row.event.status === 'PUBLISHED' && (row.slot?.startsAt ?? row.event.startsAt).getTime() > Date.now()
          ? `${site}/events/${row.event.slug}`
          : '',
      extras: this.asExtras(row.extras),
      answers: this.asAnswers(row.answers),
      offers: this.offersOf(row.promos, row.event.settings),
      discount: row.items.reduce((n, item) => n + item.discountMinor, 0),
      fee: row.feeMinor,
      gst: row.gstMinor,
      /** They asked for their money back, and nobody has answered yet. */
      refundAsk: row.status === 'CONFIRMED' && row.refundAskedAt && !row.refundDeclinedAt ? { at: row.refundAskedAt, note: row.refundNote ?? '' } : null,
    }));
    return list.sort((a, b) => (b.paidAt?.getTime() ?? 0) - (a.paidAt?.getTime() ?? 0));
  }

  /** The offers and codes a booking used, by name. Those from before names were kept are looked up in the event. */
  offersOf(used: Prisma.JsonValue, settings: Prisma.JsonValue) {
    const known = new Map(parseSettings(settings).promos.map((promo) => [promo.id, promo.name]));
    return (Array.isArray(used) ? used : []).flatMap((x) => {
      const { id, name, tickets } = x as { id?: string; name?: string; tickets?: number };
      const now = known.get(id ?? '');
      return id ? [{ name: name || now || 'An offer since deleted', tickets: tickets ?? 0 }] : [];
    });
  }

  async bookingsCsv(user: AuthUser, slug: string) {
    this.requireOrganizer(user);
    await this.requirePower(user, 'export');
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
        'GST (INR)',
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
        row.gst / 100,
        row.answers.map((answer) => `${answer.question}: ${answer.value}`).join('; '),
      ]),
    ];
    return `\uFEFF${table.map((line) => line.map(cell).join(',')).join('\r\n')}`;
  }

  /** Emails the customer. What was done to the booking stands even if this can't be queued. */
  private async tell(
    booking: { id: string; userId: string | null; buyerEmail: string | null },
    type: 'booking.cancelled' | 'refund.updated' | 'refund.declined',
    payload: Record<string, unknown>,
  ) {
    try {
      await this.notifications.enqueueBooking(booking, { type, dedupeKey: `${type}:${booking.id}`, payload });
    } catch (error) {
      this.logger.error({ bookingId: booking.id, type, reason: error instanceof Error ? error.message : 'not queued' });
    }
  }

  async cancelPaidBooking(user: AuthUser, bookingId: string) {
    this.requireOrganizer(user);
    await this.requirePower(user, 'cancel');
    const booking = await this.prisma.booking.findFirst({
      where: { id: bookingId, event: { organizerId: await this.organizerIdFor(user) } },
    });
    if (!booking || booking.status !== 'CONFIRMED') {
      throw new NotFoundException('That no longer exists, or has changed. Please refresh the page.');
    }
    await this.prisma.$transaction([
      this.prisma.booking.update({
        where: { id: bookingId },
        data:
          booking.totalMinor === 0
            ? { status: 'CANCELLED', cancelledAt: new Date() }
            : { status: 'REFUND_DUE' },
      }),
      this.prisma.ticket.updateMany({
        where: { bookingId, status: { in: ['VALID', 'CHECKED_IN'] } },
        data: { status: 'CANCELLED' },
      }),
    ]);
    await this.tell(booking, 'booking.cancelled', { wholeEvent: false });
    await this.audit(user.id, 'booking.cancel', bookingId);
  }

  /** The guest asked for their money back and doesn't get it. Their tickets still work. */
  async declineRefund(user: AuthUser, bookingId: string) {
    this.requireOrganizer(user);
    await this.requirePower(user, 'refund');
    const booking = await this.prisma.booking.findFirst({
      where: { id: bookingId, event: { organizerId: await this.organizerIdFor(user) } },
    });
    const { count } = booking
      ? await this.prisma.booking.updateMany({
          where: { id: booking.id, status: 'CONFIRMED', refundAskedAt: { not: null }, refundDeclinedAt: null },
          data: { refundDeclinedAt: new Date() },
        })
      : { count: 0 };
    if (!booking || !count) {
      throw new NotFoundException('That no longer exists, or has changed. Please refresh the page.');
    }
    await this.tell(booking, 'refund.declined', {});
    await this.audit(user.id, 'booking.refund-declined', bookingId);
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

  /** Sends one guest's money back through Razorpay. */
  async refundBooking(user: AuthUser, bookingId: string) {
    this.requireOrganizer(user);
    await this.requirePower(user, 'refund');
    const booking = await this.prisma.booking.findFirst({
      where: { id: bookingId, event: { organizerId: await this.organizerIdFor(user) } },
      select: { status: true },
    });
    if (!booking || booking.status !== 'REFUND_DUE') {
      throw new NotFoundException('That no longer exists, or has changed. Please refresh the page.');
    }
    const { status } = await this.payments.refundDue(bookingId);
    await this.audit(user.id, 'booking.refund', bookingId);
    return { status };
  }

  /**
   * Sends back what the guests of an event are owed, a few at a time so the page gets its answer.
   * Money paid to the team directly is left out: only they can return it.
   */
  async refundEvent(user: AuthUser, slug: string) {
    this.requireOrganizer(user);
    await this.requirePower(user, 'refund');
    const event = await this.requireManagedEvent(user, slug);
    const owed = {
      eventId: event.id,
      status: 'REFUND_DUE',
      payments: { some: { provider: 'RAZORPAY', status: { in: ['CAPTURED', 'PARTIALLY_REFUNDED'] } }, none: { provider: 'OFFLINE' } },
      refunds: { none: REFUND_ON_WAY.where },
    } satisfies Prisma.BookingWhereInput;
    const next = await this.prisma.booking.findMany({ where: owed, orderBy: { updatedAt: 'asc' }, take: 5, select: { id: true } });
    const results = await Promise.allSettled(next.map(({ id }) => this.payments.refundDue(id)));
    const refused = results.flatMap((result) => (result.status === 'rejected' ? [result.reason as unknown] : []));
    for (const reason of refused) {
      this.logger.error({ alert: 'refund_failed', eventId: event.id, reason: reason instanceof Error ? reason.message : 'Refund failed' });
    }
    await this.audit(user.id, 'event.refund', event.id);
    return { sent: next.length - refused.length, failed: refused.length, left: await this.prisma.booking.count({ where: owed }) };
  }

  async markRefunded(user: AuthUser, bookingId: string) {
    this.requireOrganizer(user);
    await this.requirePower(user, 'refund');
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

  /** Everyone who still has to pay for tickets the team held, or ran out of time, over every event. The first to run out leads. */
  async unpaidHolds(user: AuthUser) {
    this.requireOrganizer(user);
    const open = { booking: { status: { in: [...HOLD_STATUSES, 'EXPIRED'] } } } satisfies Prisma.GuestListHoldWhereInput;
    const lists = await this.prisma.guestList.findMany({
      where: { kind: 'paid', event: { organizerId: await this.organizerIdFor(user), status: { not: 'CANCELLED' } }, OR: [open, { holds: { some: open } }] },
      include: {
        event: { select: { slug: true, title: true } },
        booking: { include: HELD },
        ticketType: { select: { name: true } },
        holds: { where: open, include: { booking: { include: HELD }, ticketType: { select: { name: true } } } },
      },
    });
    const site = this.customerSite();
    return lists
      .flatMap((list) => this.paidHolds(list, site).filter((hold) => hold.status === 'unpaid' || hold.status === 'late').map((hold) => ({ ...hold, event: list.event.title, eventId: list.event.slug })))
      .sort((a, b) => (a.payBy ?? '').localeCompare(b.payBy ?? ''));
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
        fee: hold.booking?.feeMinor ?? 0, // not owed when they pay the team directly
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
      const { id, payUrl } = await this.createPaidList(user.id, event, change);
      return { id, payUrl };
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

  paidListStatus(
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

  /** `by` is who did it, or null for the waitlist's own offers. */
  async createPaidList(
    by: string | null,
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
      /** Says why they get the link, in the email. */
      message?: string;
      /** Free tickets wait for the guest to say yes, as those with a price wait for the payment. */
      ask?: boolean;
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
    items.forEach((item) => assertPrice(item.unitPriceMinor));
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
      {},
      change.collect ? NO_FEE : this.fee(),
    );
    if (sums.total > 0 && sums.total < 100) {
      throw new BadRequestException('The smallest payment is ₹1, or free.');
    }
    assertTotal(sums.total, items.map((item) => ({ price: item.unitPriceMinor, count: item.quantity })));
    const token = randomBytes(32).toString('base64url');
    const holdUntil = new Date(Date.now() + change.payMinutes * 60_000);
    const expiresAt = holdUntil.getTime() < slot.startsAt.getTime() ? holdUntil : slot.startsAt;
    if (expiresAt.getTime() <= Date.now()) {
      throw new BadRequestException('Choose a time to pay that is still to come.');
    }

    const created = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM event_slots WHERE id = ${slot.id}::uuid FOR UPDATE`;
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
      if (
        !fits(
          await this.slotUsage(slot.id, tx),
          slot.capacity,
          event.ticketTypes,
          items.map(({ type, quantity }) => ({ id: type.id, count: quantity, admits: type.admits })),
          [],
          settings.addons,
        )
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
          gstMinor: sums.gst,
          tokenCiphertext: this.sealed(token),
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
        if (!change.ask) await this.payments.confirmGuestFree(created.booking.id);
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
    if (!change.collect && (created.booking.totalMinor > 0 || change.ask)) {
      await this.mail.sendPayLink({
        to: change.contactEmail,
        name: change.contactName,
        bookingId: created.booking.id,
        url: payUrl,
        payBy: expiresAt,
        message: change.message,
      }).catch(() => undefined);
    }
    await this.audit(by, 'list.paid', event.id);
    return { id: created.hold.id, bookingId: created.booking.id, payUrl: created.booking.totalMinor > 0 && !change.collect ? payUrl : '' };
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

  /** Says what is wrong when a date or name is there already, instead of failing. */
  private async unlessTaken<T>(write: Promise<T>, message: string): Promise<T> {
    try {
      return await write;
    } catch (error) {
      throw this.isUnique(error) ? new ConflictException(message) : error;
    }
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
    const used = await usageOf(this.prisma, event.slots.map((slot) => slot.id));
    for (const slot of event.slots) {
      const usage = used(slot.id);
      const kept = await this.keptForWaitlist(slot, event.ticketTypes, settings, this.prisma, usage);
      slots.push({
        id: slot.id,
        startsAt: slot.startsAt.toISOString(),
        left: kept.length === event.ticketTypes.length ? 0 : Math.max(0, slot.capacity - usage.peoplePaid - usage.peopleHeld),
        kept, // tickets that go to the waitlist first
        sold: usage.soldByType,
        extras: usage.extras,
      });
    }
    const types = event.ticketTypes.map((type) => this.toTicket(type));
    return {
      ...base,
      settings: {
        ...publicSettings(settings),
        fee: this.fee(),
        // The limit a guest sees is what is left of it, so the page prices as the order will.
        promos: publicSettings(settings)
          .promos.filter((promo) => left[promo.id] !== 0)
          .map((promo) => ({ ...promo, limit: left[promo.id] ?? null })),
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
    return (await usageOf(tx, [slotId]))(slotId);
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
    const rows = await tx.$queryRaw<{ id: string; tickets: number }[]>`
      SELECT p->>'id' AS id, sum((p->>'tickets')::int)::int AS tickets
      FROM bookings b, jsonb_array_elements(CASE WHEN jsonb_typeof(b.promos) = 'array' THEN b.promos ELSE '[]' END) p
      WHERE b.event_id = ${eventId}::uuid AND ${takesPlaces()} GROUP BY 1`;
    const used = Object.fromEntries(rows.map((row) => [row.id, row.tickets]));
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
        duration: booking.event.duration,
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
        gstMode: settings.gstMode,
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
      refund: {
        until: booking.refundAskedAt ? null : (this.refundUntil(booking)?.toISOString() ?? null),
        state: !booking.refundAskedAt ? '' : booking.refundDeclinedAt ? 'declined' : 'asked',
      },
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
    const date = new Date(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value) ? `${value}:00+05:30` : value);
    if (Number.isNaN(date.getTime()) || !isDay(value.slice(0, 10))) {
      throw new BadRequestException('Choose a date and time');
    }
    return date;
  }

  async requireManagedEvent(user: AuthUser, slug: string) {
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
    const typed = name.trim();
    const key = typed.normalize().toLowerCase();
    const slug = slugify(typed);
    // "संगीत" and "భోజనం" have no Latin letters, so both have the same slug. A category with another name is never taken over: it gets its own.
    const same = (row: { name: string }) => row.name.normalize().toLowerCase() === key;
    const save = (at: string) => this.prisma.eventCategory.upsert({ where: { slug: at }, update: {}, create: { name: typed, slug: at } });
    const found = await save(slug);
    return same(found) ? found : save(`${slug.slice(0, 60)}-${createHash('sha256').update(key).digest('hex').slice(0, 12)}`);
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
        city: name.includes(',') ? name.split(',').at(-1)!.trim() : '', // nobody is asked for it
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
      version: typeof row.version === 'string' ? row.version : '',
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
        if (quantity !== null && (!Number.isInteger(quantity) || quantity < 0 || quantity > 100_000)) {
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
