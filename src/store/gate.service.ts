import { Injectable, NotFoundException } from '@nestjs/common';
import { hashToken } from '../auth/crypto/token-hash.js';
import type { AuthUser } from '../auth/types/auth-user.js';
import { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { StoreAccess } from './access.js';
import { ticketsIn } from './capacity.js';
import { readCode } from './codes.js';
import { GateLiveService } from './gate-live.service.js';
import { parseRules, parseSettings } from './offer.js';

/** The door: who may come in on a date, and who has. */
@Injectable()
export class GateService extends StoreAccess {
  constructor(
    protected readonly prisma: PrismaService,
    private readonly live: GateLiveService,
  ) {
    super();
  }

  async listGateSlots(user: AuthUser, slotId?: string) {
    this.requireGate(user);
    const since = new Date(Date.now() - 86_400_000);
    const slots = await this.prisma.eventSlot.findMany({
      where: {
        startsAt: { gt: since },
        ...(slotId ? { id: slotId } : {}),
        event: { organizerId: await this.organizerIdFor(user), status: { not: 'CANCELLED' } },
      },
      include: {
        event: { include: { venue: true } },
      },
      orderBy: { startsAt: 'asc' },
    });
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
    const count = await ticketsIn(this.prisma, slots.map((slot) => slot.id));
    const open = slots.filter((slot) => slot.event.status === 'PUBLISHED' || count(slot.id).sold > 0);
    const listed = await this.listedByEvent(open.map((slot) => slot.eventId));
    const listArrived = await this.listArrivedBySlot(open.map((slot) => slot.id));
    return open.map((slot) => {
      const day = slot.startsAt.toLocaleDateString('en-CA', {
        timeZone: 'Asia/Kolkata',
      });
      return {
        id: slot.id,
        title: slot.event.title,
        venue: slot.event.venue.name,
        startsAt: slot.startsAt,
        today: day === today,
        ...count(slot.id),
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
    if (!ticket || ticket.booking.event.organizerId !== (await this.organizerIdFor(user))) {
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
    const slot = await this.requireGateSlot(user, slotId);
    const typed = search.trim().toLowerCase().slice(0, 100);
    const q = /^[+\d][\d\s()+-]*$/.test(typed) ? typed.replace(/\D/g, '') : typed;
    // One more than is shown, so the page can say there are more.
    const found = await this.prisma.$queryRaw<{ id: string }[]>`
      SELECT b.id FROM bookings b WHERE b.slot_id = ${slotId}::uuid AND b.status = 'CONFIRMED'
        AND (strpos(lower(concat_ws(' ', b.code, nullif(b.buyer_name, ''), nullif(b.buyer_email, ''), nullif(regexp_replace(b.buyer_phone, '\\D', '', 'g'), ''))), ${q}) > 0
          OR EXISTS (SELECT 1 FROM tickets t WHERE t.booking_id = b.id AND t.token_hash = ${hashToken(readCode(typed))}))
      ORDER BY lower(coalesce(b.buyer_name, '')), b.id LIMIT 51`;
    const bookings = await this.prisma.booking.findMany({
      where: { id: { in: found.map((row) => row.id) } },
      include: {
        tickets: { include: { ticketType: true }, orderBy: { position: 'asc' } },
        items: true,
      },
    });
    const settings = parseSettings(slot.event.settings);
    const paid = bookings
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
    await this.requireGateSlot(user, slotId);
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
    const rows = await this.prisma.$queryRaw<{ id: string; people: number }[]>`
      SELECT l.event_id::text AS id, sum(1 + g.plus)::int AS people FROM guest_lists l JOIN list_guests g ON g.list_id = l.id
      WHERE l.event_id = ANY(${[...new Set(eventIds)]}::uuid[]) AND l.kind = 'free' GROUP BY 1`;
    for (const row of rows) {
      counts.set(row.id, row.people);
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

  private async requireGateSlot(user: AuthUser, slotId: string) {
    const slot = await this.prisma.eventSlot.findFirst({
      where: { id: slotId, event: { organizerId: await this.organizerIdFor(user), status: { not: 'CANCELLED' } } },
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
        // Someone let in already is skipped. A failed insert would end the whole transaction, and nobody would get in.
        const { count } = await tx.listEntry.createMany({
          data: [{ guestId: guest.id, slotId, place: row.place, staffUserId: user.id }],
          skipDuplicates: true,
        });
        if (count) changed.push(id);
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
    const slot = await this.prisma.eventSlot.findUnique({ where: { id: slotId }, select: { eventId: true } });
    if (!slot) return;
    const count = await ticketsIn(this.prisma, [slotId]);
    const listed = await this.listedByEvent([slot.eventId]);
    const listArrived = await this.listArrivedBySlot([slotId]);
    await this.live.publish(slotId, [
      {
        type: 'count',
        ...count(slotId),
        listed: listed.get(slot.eventId) ?? 0,
        listArrived: listArrived.get(slotId) ?? 0,
      },
      { type: 'arrivals', tickets, arrived },
    ]);
  }
}
