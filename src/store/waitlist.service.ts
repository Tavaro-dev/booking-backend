import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException, type OnModuleInit } from '@nestjs/common';
import { JobsService } from '../infrastructure/jobs/jobs.service.js';
import type { AuthUser } from '../auth/types/auth-user.js';
import { BookingMailService } from '../mail/booking-mail.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import type { WaitlistJoinDto } from './dto/insights.dto.js';
import { indiaNow, isLive, parseRules, parseSettings, saleState } from './offer.js';
import { StoreService } from './store.service.js';

const WAITING = { offeredAt: null, removedAt: null };

/** People waiting for a sold-out ticket. An offer holds a place for them and emails a payment link, as Add booking does. */
@Injectable()
export class WaitlistService implements OnModuleInit {
  private readonly logger = new Logger(WaitlistService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly store: StoreService,
    private readonly mail: BookingMailService,
    private readonly jobs: JobsService,
  ) {}

  onModuleInit(): void {
    this.jobs.every(60_000, 'waitlist', () => this.offerFreed());
  }


  async join(idOrSlug: string, dto: WaitlistJoinDto, pass: string) {
    const event = await this.store.openEventFor(idOrSlug, pass);
    const slot = event.slots.find((row) => row.id === dto.slotId);
    const type = event.ticketTypes.find((row) => row.id === dto.ticketTypeId);
    const settings = parseSettings(event.settings);
    const { waitlist } = settings;
    const rules = parseRules(type?.rules);
    if (!slot || !type || rules.hidden || !waitlist.open || (waitlist.on && !waitlist.on.includes(rules.key)) || saleState(rules, indiaNow()) !== 'live') {
      throw new BadRequestException("This ticket doesn't have a waitlist.");
    }
    if (dto.count > waitlist.each) throw new BadRequestException(`You can ask for up to ${waitlist.each}.`);
    if (waitlist.phone && !dto.phone) throw new BadRequestException('Please enter your phone number.');
    const email = dto.email.trim().toLowerCase();
    const name = dto.name.trim();
    if (!name) throw new BadRequestException('Please enter your name.');
    const isNew = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM event_slots WHERE id = ${slot.id}::uuid FOR UPDATE`;
      if (await tx.waitlistEntry.count({ where: { ...WAITING, slotId: slot.id, ticketTypeId: type.id, email } })) return false; // sent twice
      const free = await this.store.freePlaces(slot, event.ticketTypes, tx);
      const kept = await this.store.keptForWaitlist(slot, event.ticketTypes, settings, tx); // for the people already on it
      if (!kept.includes(type.id) && (waitlist.on ? free.of(type.id) > 0 : free.people > 0)) {
        throw new ConflictException('These tickets are on sale now, so you can book them.');
      }
      if (waitlist.most !== null && (await tx.waitlistEntry.count({ where: { ...WAITING, slotId: slot.id, ...(waitlist.on && { ticketTypeId: type.id }) } })) >= waitlist.most) {
        throw new ConflictException('The waitlist is full.');
      }
      await tx.waitlistEntry.create({ data: { eventId: event.id, slotId: slot.id, ticketTypeId: type.id, name, email, phone: dto.phone.trim(), quantity: dto.count } });
      return true;
    });
    if (isNew) {
      await this.mail
        .sendWaitlistJoined({ to: email, name, text: waitlist.joined, tickets: `${dto.count} ${type.name}`, event: { title: event.title, startsAt: slot.startsAt, venue: event.venue } })
        .catch((error: unknown) => this.logger.warn(`Waitlist email not sent: ${error instanceof Error ? error.message : 'unknown'}`));
    }
    return { joined: true };
  }

  /** Everyone still on it, in the order they joined. */
  async list(user: AuthUser, slug: string) {
    this.store.requireOrganizer(user);
    const event = await this.store.requireManagedEvent(user, slug);
    const rows = await this.prisma.waitlistEntry.findMany({
      where: { eventId: event.id, removedAt: null },
      include: { slot: { select: { startsAt: true } }, ticketType: { select: { name: true } }, booking: { select: { status: true, expiresAt: true } } },
      orderBy: { createdAt: 'asc' },
      take: 5000,
    });
    return rows.map((row) => {
      const state = this.stateOf(row);
      return {
        id: row.id, name: row.name, email: row.email, phone: row.phone, count: row.quantity, ticket: row.ticketType.name,
        startsAt: row.slot.startsAt, joinedAt: row.createdAt, state, until: state === 'offered' ? row.booking?.expiresAt ?? null : null,
      };
    });
  }

  private stateOf(row: { offeredAt: Date | null; booking: { status: string; expiresAt: Date | null } | null }) {
    if (!row.offeredAt) return 'waiting' as const;
    const status = this.store.paidListStatus(row.booking);
    return status === 'paid' ? ('booked' as const) : status === 'unpaid' ? ('offered' as const) : ('missed' as const);
  }

  async offer(user: AuthUser, id: string) {
    this.store.requireOrganizer(user);
    const entry = await this.mine(user, id);
    const state = this.stateOf(entry);
    if (state === 'booked') throw new BadRequestException('They have already booked.');
    if (state === 'offered') throw new BadRequestException('They already have an offer.');
    await this.give(entry, user.id);
  }

  async remove(user: AuthUser, id: string) {
    this.store.requireOrganizer(user);
    const entry = await this.mine(user, id);
    if (this.stateOf(entry) === 'offered') throw new BadRequestException('They have an offer. Cancel it in Bookings first, or wait until it runs out.');
    await this.prisma.waitlistEntry.update({ where: { id: entry.id }, data: { removedAt: new Date() } });
  }

  private async mine(user: AuthUser, id: string) {
    const organizerId = await this.store.organizerIdFor(user);
    const entry = await this.prisma.waitlistEntry.findFirst({
      where: { id, removedAt: null, event: { organizerId } },
      include: { booking: { select: { status: true, expiresAt: true } } },
    });
    if (!entry) throw new NotFoundException('They are no longer on the waitlist. Please refresh the page.');
    return entry;
  }

  /** Holds the places and emails the link. Two servers, or two of the team, can't offer the same person twice. */
  private async give(entry: { id: string; eventId: string; offeredAt: Date | null; bookingId: string | null; slotId: string; ticketTypeId: string; quantity: number; name: string; email: string; phone: string }, by: string | null) {
    const event = await this.prisma.event.findUniqueOrThrow({ where: { id: entry.eventId }, include: { slots: true, ticketTypes: true, venue: true, category: true } });
    if (event.status !== 'PUBLISHED' || !isLive(event.goesLiveAt)) throw new BadRequestException('Put the event on sale first.');
    const type = event.ticketTypes.find((row) => row.id === entry.ticketTypeId);
    const { waitlist } = parseSettings(event.settings);
    const { count } = await this.prisma.waitlistEntry.updateMany({ where: { id: entry.id, offeredAt: entry.offeredAt, removedAt: null }, data: { offeredAt: new Date(), bookingId: null } });
    if (!count) throw new ConflictException('Someone else just did this. Please refresh the page.');
    try {
      const { bookingId } = await this.store.createPaidList(by, event, {
        id: '', contactName: entry.name, contactPhone: entry.phone, contactEmail: entry.email, slotId: entry.slotId,
        items: [{ ticketTypeId: entry.ticketTypeId, quantity: entry.quantity, unitPriceMinor: type?.priceMinor ?? 0 }],
        payMinutes: waitlist.minutes, collect: false, paidBy: null, message: waitlist.offered || 'A spot just opened up.', ask: true,
      });
      await this.prisma.waitlistEntry.update({ where: { id: entry.id }, data: { bookingId } });
    } catch (error) {
      await this.prisma.waitlistEntry.update({ where: { id: entry.id }, data: { offeredAt: entry.offeredAt, bookingId: entry.bookingId } });
      throw error;
    }
  }

  /** Offers freed places to the next people in line, for events that do this by themselves. */
  async offerFreed() {
    const slots = await this.prisma.waitlistEntry.findMany({
      where: { ...WAITING, slot: { startsAt: { gt: new Date() } }, event: { status: 'PUBLISHED' } },
      distinct: ['slotId'],
      select: { slot: true, event: { select: { settings: true, goesLiveAt: true, ticketTypes: true } } },
    });
    for (const { slot, event } of slots) {
      const { waitlist } = parseSettings(event.settings);
      if (!waitlist.open || !waitlist.auto || !isLive(event.goesLiveAt)) continue;
      const line = await this.prisma.waitlistEntry.findMany({ where: { ...WAITING, slotId: slot.id }, orderBy: { createdAt: 'asc' } });
      for (const entry of line) {
        const free = await this.store.freePlaces(slot, event.ticketTypes);
        if (free.people < 1) break;
        if (free.of(entry.ticketTypeId) < entry.quantity) continue;
        await this.give(entry, null).catch((error: unknown) => this.logger.warn(`Waitlist offer not made: ${error instanceof Error ? error.message : 'unknown'}`));
      }
    }
  }
}
