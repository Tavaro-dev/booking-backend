import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import type { AuthUser } from '../auth/types/auth-user.js';
import { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import type { BookingPageDto, CustomerPageDto, ReportDto } from './dto/insights.dto.js';
import { hashToken } from '../auth/crypto/token-hash.js';
import { readCode } from './codes.js';
import { StoreService } from './store.service.js';

const STATUS = { paid: 'CONFIRMED', refund_due: 'REFUND_DUE', refunded: 'REFUNDED', cancelled: 'CANCELLED', unfinished: undefined, asked: undefined } as const;
type Counted = { paid: number; refund_due: number; refunded: number; cancelled: number; unfinished: number; people: number; week: number; taken: number; direct: number; due: number; owed: number; asked: number };
type BookingPage = { rows: Awaited<ReturnType<StoreService['bookingRows']>>; total: number; page: number; sums: Counted; dates: { at: Date; people: number; arrived: number }[] };
/** How long a checkout nobody paid for is worth asking about. */
const UNFINISHED_DAYS = 30;
/** Without a booking for this many days a customer has gone quiet. */
const QUIET = 180;

const SOLD = Prisma.sql`(b.status IN ('CONFIRMED', 'REFUND_DUE', 'REFUNDED') OR (b.status = 'CANCELLED' AND b.confirmed_at IS NOT NULL))`;
/**
 * A guest filled in their details on the site, and the time to pay ran out. Each person once for an event, by their last try,
 * and not when they did book, or are trying again right now. What the team held for someone is in `unpaidHolds`.
 */
// The app's own clock, as it also wrote these times: the database may be set to another time zone.
const unfinishedNow = () => Prisma.sql`(b.confirmed_at IS NULL AND b.buyer_email IS NOT NULL AND b.created_at > ${new Date(Date.now() - UNFINISHED_DAYS * 86_400_000)}
  AND (b.status IN ('CANCELLED', 'EXPIRED') OR (b.status IN ('RESERVED', 'PAYMENT_PENDING', 'PAYMENT_FAILED') AND b.expires_at <= ${new Date()}))
  AND NOT EXISTS (SELECT 1 FROM payments x WHERE x.booking_id = b.id AND x.status IN ('CAPTURED', 'PARTIALLY_REFUNDED', 'REFUNDED'))
  AND NOT EXISTS (SELECT 1 FROM guest_lists x WHERE x.booking_id = b.id)
  AND NOT EXISTS (SELECT 1 FROM guest_list_holds x WHERE x.booking_id = b.id)
  AND NOT EXISTS (SELECT 1 FROM waitlist_entries x WHERE x.booking_id = b.id)
  AND NOT EXISTS (SELECT 1 FROM bookings o WHERE o.event_id = b.event_id AND lower(o.buyer_email) = lower(b.buyer_email) AND o.status IN ('CONFIRMED', 'REFUND_DUE', 'REFUNDED'))
  AND NOT EXISTS (SELECT 1 FROM bookings o WHERE o.event_id = b.event_id AND lower(o.buyer_email) = lower(b.buyer_email) AND (o.created_at, o.id) > (b.created_at, b.id)))`;

type About = { came: number; missed: number; deals: number; news: boolean | null; labels: string[] };

/** Finds, counts and adds up bookings in the database, so a page never has to load them all. */
@Injectable()
export class InsightsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly store: StoreService,
  ) {}

  /** Every booking the team sees (`bookingRows` has the same rule), with what is needed to look through them. */
  private seen(organizerId: string, eventId?: string, which = SOLD) {
    return Prisma.sql`seen AS (
      SELECT b.id, b.event_id, b.status::text AS status, b.total_minor AS total, b.fee_minor AS fee, b.gst_minor AS gst, b.status = 'CONFIRMED' AND b.refund_asked_at IS NOT NULL AND b.refund_declined_at IS NULL AS asked, b.discount_minor AS less, b.code,
        coalesce(b.buyer_name, '') AS name, coalesce(b.buyer_email, '') AS email, coalesce(b.buyer_phone, '') AS phone, coalesce(b.buyer_city, '') AS city, b.wants_news AS news, b.promos,
        coalesce(b.confirmed_at, p.paid_at, b.created_at) AS paid_at,
        coalesce(s.starts_at, e.starts_at) AS starts_at,
        CASE WHEN b.total_minor = 0 THEN '' WHEN p.provider = 'OFFLINE' THEN coalesce(p.paid_by, 'offline') WHEN p.provider IS NULL THEN '' ELSE 'online' END AS way,
        coalesce((SELECT sum(i.quantity * i.admits) FROM booking_items i WHERE i.booking_id = b.id), 0)::int AS people,
        (SELECT count(*) FROM tickets t WHERE t.booking_id = b.id AND t.checked_in_at IS NOT NULL)::int AS arrived,
        b.status = 'REFUND_DUE' AND EXISTS (SELECT 1 FROM refunds r WHERE r.booking_id = b.id AND r.amount_minor >= b.total_minor AND ${StoreService.refundOnWay('r')}) AS refunding
      FROM bookings b
      JOIN events e ON e.id = b.event_id
      LEFT JOIN event_slots s ON s.id = b.slot_id
      LEFT JOIN LATERAL (SELECT provider, paid_at, paid_by FROM payments WHERE booking_id = b.id ORDER BY created_at DESC LIMIT 1) p ON true
      WHERE e.organizer_id = ${organizerId}::uuid ${eventId ? Prisma.sql`AND b.event_id = ${eventId}::uuid` : Prisma.empty}
        AND ${which}
    )`;
  }

  /** A phone number is found however it was typed, as `finds` does in the organizer app. */
  private matches(q: string, columns: string[]) {
    const look = q.trim().toLowerCase();
    if (!look) return Prisma.sql`true`;
    const digits = /^[\d\s()+.-]+$/.test(look) ? look.replace(/\D/g, '').slice(-10) : '';
    const any = columns.map((column) => Prisma.sql`strpos(lower(${Prisma.raw(column)}), ${look}) > 0`);
    if (digits.length > 3) any.push(Prisma.sql`strpos(regexp_replace(phone, '\\D', '', 'g'), ${digits}) > 0`);
    return Prisma.sql`(${Prisma.join(any, ' OR ')})`;
  }

  async bookings(user: AuthUser, slug: string | undefined, ask: BookingPageDto): Promise<BookingPage> {
    this.store.requireOrganizer(user);
    const organizerId = await this.store.organizerIdFor(user);
    const event = slug === undefined ? undefined : await this.store.requireManagedEvent(user, slug);
    const seen = this.seen(organizerId, event?.id);
    const unfinished = ask.status === 'unfinished';
    const list = unfinished ? this.seen(organizerId, event?.id, unfinishedNow()) : seen;
    const where = Prisma.sql`(${this.matches(ask.q, ['code', 'name', 'email', 'phone', "(SELECT coalesce(string_agg(i.name, ', '), '') FROM booking_items i WHERE i.booking_id = seen.id)"])}
      OR EXISTS (SELECT 1 FROM tickets t WHERE t.booking_id = seen.id AND t.token_hash = ${hashToken(readCode(ask.q))}))
      ${ask.status === 'asked' ? Prisma.sql`AND asked` : ask.status && !unfinished ? Prisma.sql`AND status = ${STATUS[ask.status]}` : Prisma.empty}
      ${ask.at ? Prisma.sql`AND starts_at = ${new Date(ask.at)}` : Prisma.empty}`;
    const order = ask.order === 'date' ? Prisma.sql`starts_at, paid_at DESC, id DESC` : Prisma.sql`paid_at DESC, id DESC`;
    const [found, sums, [left], dates] = await Promise.all([
      this.prisma.$queryRaw<{ id: string; n: number }[]>`WITH ${list} SELECT id, (count(*) OVER ())::int AS n FROM seen WHERE ${where} ORDER BY ${order} LIMIT ${ask.per} OFFSET ${ask.page * ask.per}`,
      this.prisma.$queryRaw<Counted[]>`WITH ${seen}
        SELECT (count(*) FILTER (WHERE status = 'CONFIRMED'))::int AS paid, (count(*) FILTER (WHERE status = 'REFUND_DUE'))::int AS refund_due,
          (count(*) FILTER (WHERE status = 'REFUNDED'))::int AS refunded, (count(*) FILTER (WHERE status = 'CANCELLED'))::int AS cancelled,
          coalesce(sum(people) FILTER (WHERE status = 'CONFIRMED'), 0)::int AS people,
          coalesce(sum(people) FILTER (WHERE status = 'CONFIRMED' AND paid_at >= now() - interval '7 days'), 0)::int AS week,
          coalesce(sum(total) FILTER (WHERE status = 'CONFIRMED'), 0)::float8 AS taken,
          coalesce(sum(total) FILTER (WHERE status = 'CONFIRMED' AND way NOT IN ('', 'online')), 0)::float8 AS direct,
          (count(*) FILTER (WHERE asked))::int AS asked,
          (count(*) FILTER (WHERE status = 'REFUND_DUE' AND NOT refunding))::int AS due,
          coalesce(sum(total) FILTER (WHERE status = 'REFUND_DUE' AND NOT refunding), 0)::float8 AS owed
        FROM seen`,
      this.prisma.$queryRaw<{ unfinished: number }[]>`SELECT count(*)::int AS unfinished FROM bookings b JOIN events e ON e.id = b.event_id
        WHERE e.organizer_id = ${organizerId}::uuid ${event ? Prisma.sql`AND b.event_id = ${event.id}::uuid` : Prisma.empty} AND ${unfinishedNow()}`,
      event
        ? this.prisma.$queryRaw<{ at: Date; people: number; arrived: number }[]>`WITH ${seen}
            SELECT starts_at AS at, coalesce(sum(people) FILTER (WHERE status = 'CONFIRMED'), 0)::int AS people, coalesce(sum(arrived) FILTER (WHERE status = 'CONFIRMED'), 0)::int AS arrived
            FROM seen GROUP BY starts_at ORDER BY starts_at`
        : [],
    ]);
    // Past the last page, as after the last one on it was refunded: the last page there is.
    if (!found.length && ask.page > 0) {
      const [{ n }] = await this.prisma.$queryRaw<{ n: number }[]>`WITH ${list} SELECT count(*)::int AS n FROM seen WHERE ${where}`;
      return this.bookings(user, slug, { ...ask, page: Math.max(0, Math.min(ask.page, Math.ceil(n / ask.per)) - 1) });
    }
    return { rows: await this.rows(found.map((row) => row.id), unfinished), total: found[0]?.n ?? 0, page: ask.page, sums: { ...sums[0], ...left }, dates };
  }

  /** The full bookings, in the order of `ids`. */
  private async rows(ids: string[], unfinished = false) {
    if (!ids.length) return [];
    const at = new Map(ids.map((id, i) => [id, i]));
    return (await this.store.bookingRows({ id: { in: ids } }, unfinished)).sort((a, b) => at.get(a.id)! - at.get(b.id)!);
  }

  /** Which bookings are whose, and what each of them says about the person. */
  private known(organizerId: string) {
    // Not coming only counts at a door where someone was let in, half a day after it opened.
    return Prisma.sql`${this.seen(organizerId)}, known AS (
      SELECT *, coalesce(nullif(lower(email), ''), nullif(phone, ''), id::text) AS who,
        CASE WHEN status <> 'CONFIRMED' THEN '' WHEN arrived > 0 THEN 'came'
          WHEN starts_at < ${new Date(Date.now() - 43_200_000)} AND bool_or(arrived > 0) OVER (PARTITION BY event_id, starts_at) THEN 'missed' ELSE '' END AS door
      FROM seen
    )`;
  }

  /** One person for each email. Without one the phone decides, and without either a booking stands alone, as `customerKey` does. */
  private people(organizerId: string) {
    return Prisma.sql`${this.known(organizerId)}, people AS (
      SELECT who,
        (array_agg(name ORDER BY paid_at DESC))[1] AS name, (array_agg(email ORDER BY paid_at DESC))[1] AS email, (array_agg(phone ORDER BY paid_at DESC))[1] AS phone,
        coalesce((array_agg(city ORDER BY paid_at DESC) FILTER (WHERE city <> ''))[1], '') AS city, array_agg(id::text) AS ids,
        (count(*) FILTER (WHERE status = 'CONFIRMED'))::int AS n, coalesce(sum(total) FILTER (WHERE status = 'CONFIRMED'), 0)::float8 AS spent, max(paid_at) FILTER (WHERE status = 'CONFIRMED') AS last,
        coalesce(array_agg(event_id) FILTER (WHERE status = 'CONFIRMED'), '{}') AS events,
        coalesce(array_agg((paid_at AT TIME ZONE 'Asia/Kolkata')::date) FILTER (WHERE status = 'CONFIRMED'), '{}') AS days,
        (count(*) FILTER (WHERE door = 'came'))::int AS came, (count(*) FILTER (WHERE door = 'missed'))::int AS missed,
        (count(*) FILTER (WHERE status = 'CONFIRMED' AND less > 0))::int AS deals,
        -- Their latest answer. A booking the team made for them says nothing about it.
        (array_agg(news ORDER BY paid_at DESC) FILTER (WHERE news IS NOT NULL))[1] AS news
      FROM known GROUP BY who
    ), staged AS (
      SELECT people.*, coalesce((SELECT labels FROM customer_notes c WHERE c.organizer_id = ${organizerId}::uuid AND c.customer = who), '{}') AS labels, CASE WHEN n = 0 THEN 'none'
        WHEN (now() AT TIME ZONE 'Asia/Kolkata')::date - (last AT TIME ZONE 'Asia/Kolkata')::date > ${QUIET} THEN 'quiet'
        WHEN n > 1 THEN 'back' ELSE 'once' END AS stage FROM people
    )`;
  }

  async customers(user: AuthUser, ask: CustomerPageDto) {
    this.store.requireOrganizer(user);
    const organizerId = await this.store.organizerIdFor(user);
    const people = this.people(organizerId);
    const yes = (on: unknown, sql: Prisma.Sql) => (on === undefined || on === '' ? Prisma.empty : Prisma.sql`AND ${sql}`);
    const where = Prisma.sql`${this.matches(ask.q, ['name', 'email', 'phone', 'city'])}
      ${yes(ask.event, Prisma.sql`(SELECT id FROM events WHERE slug = ${ask.event} AND organizer_id = ${organizerId}::uuid) = ANY(events)`)}
      ${yes(ask.city, Prisma.sql`lower(trim(city)) = ${ask.city?.trim().toLowerCase()}`)}
      ${yes(ask.min, Prisma.sql`spent >= ${(ask.min ?? 0) * 100}`)}
      ${yes(ask.from ?? ask.to, Prisma.sql`EXISTS (SELECT 1 FROM unnest(days) AS d WHERE d BETWEEN ${ask.from ?? '2000-01-01'}::date AND ${ask.to ?? '2999-12-31'}::date)`)}
      ${yes(ask.label, Prisma.sql`${ask.label} = ANY(labels)`)}
      ${yes(ask.habit, ask.habit === 'news' ? Prisma.sql`news` : Prisma.sql`${Prisma.raw({ came: 'came', missed: 'missed', offer: 'deals', news: 'news' }[ask.habit ?? 'came'])} > 0`)}`;
    const order = { spent: Prisma.sql`spent DESC, who`, last: Prisma.sql`last DESC NULLS LAST, who`, often: Prisma.sql`n DESC, who`, name: Prisma.sql`lower(name), who` }[ask.sort];
    const [found, groups, all, events, cities, labels] = await Promise.all([
      this.prisma.$queryRaw<({ ids: string[] } & About)[]>`WITH ${people} SELECT ids, came, missed, deals, news, labels FROM staged WHERE ${where} ${ask.group ? Prisma.sql`AND stage = ${ask.group}` : Prisma.empty} ORDER BY ${order} LIMIT ${ask.per} OFFSET ${ask.page * ask.per}`,
      this.prisma.$queryRaw<{ stage: string; n: number }[]>`WITH ${people} SELECT stage, count(*)::int AS n FROM staged WHERE ${where} GROUP BY stage`,
      this.prisma.$queryRaw<{ stage: string; n: number; spent: number }[]>`WITH ${people} SELECT stage, count(*)::int AS n, sum(spent)::float8 AS spent FROM staged GROUP BY stage`,
      // What there is to choose from.
      this.prisma.$queryRaw<{ id: string; title: string }[]>`SELECT slug AS id, title FROM events e WHERE organizer_id = ${organizerId}::uuid AND EXISTS (SELECT 1 FROM bookings b WHERE b.event_id = e.id AND b.status = 'CONFIRMED') ORDER BY starts_at DESC LIMIT 200`,
      this.prisma.$queryRaw<{ city: string }[]>`WITH ${people} SELECT min(trim(city)) AS city FROM staged WHERE trim(city) <> '' GROUP BY lower(trim(city)) ORDER BY count(*) DESC, 1 LIMIT 100`,
      this.labels(organizerId),
    ]);
    const count = (list: { stage: string; n: number }[]) => Object.fromEntries(['back', 'once', 'quiet', 'none'].map((stage) => [stage, list.find((row) => row.stage === stage)?.n ?? 0]));
    return { rows: await this.rows(found.flatMap((row) => row.ids)), order: found.map((row) => row.ids), about: found.map(({ came, missed, deals, news, labels }) => ({ came, missed, deals, news, labels })), choices: { events, cities: cities.map((row) => row.city), labels }, found: count(groups), all: count(all), spent: all.reduce((n, row) => n + row.spent, 0) };
  }

  /** Every label the team has given someone. */
  private async labels(organizerId: string) {
    const rows = await this.prisma.$queryRaw<{ label: string }[]>`SELECT DISTINCT unnest(labels) AS label FROM customer_notes WHERE organizer_id = ${organizerId}::uuid ORDER BY 1`;
    return rows.map((row) => row.label);
  }

  /** What whoever made this booking is like: whether they come, use offers and want news, and the team's labels. */
  async about(user: AuthUser, bookingId: string) {
    const { organizerId, customer } = await this.store.customerKey(user, bookingId);
    const [[found], labels] = await Promise.all([
      this.prisma.$queryRaw<About[]>`WITH ${this.people(organizerId)} SELECT came, missed, deals, news, labels FROM staged WHERE who = ${customer}`,
      this.labels(organizerId),
    ]);
    if (!found) throw new NotFoundException('Customer not found');
    return { ...found, known: labels };
  }

  /** Where customers come from, what brings them back and which offers they use. Only bookings that went ahead. */
  async customerInsights(user: AuthUser) {
    this.store.requireOrganizer(user);
    const organizerId = await this.store.organizerIdFor(user);
    const people = this.people(organizerId);
    // Someone is new at the first event they booked, and in the month of that booking.
    const firsts = Prisma.sql`${this.known(organizerId)}, kept AS (SELECT *, min(paid_at) OVER (PARTITION BY who) AS first FROM known WHERE status = 'CONFIRMED')`;
    const [[totals], cities, events, months, used] = await Promise.all([
      this.prisma.$queryRaw<{ people: number; back: number; came: number; missed: number; news: number; asked: number }[]>`WITH ${people}
        SELECT (count(*) FILTER (WHERE n > 0))::int AS people, (count(*) FILTER (WHERE n > 1))::int AS back, coalesce(sum(came), 0)::int AS came, coalesce(sum(missed), 0)::int AS missed,
          (count(*) FILTER (WHERE news))::int AS news, (count(*) FILTER (WHERE news IS NOT NULL))::int AS asked FROM staged`,
      this.prisma.$queryRaw<{ city: string; people: number; back: number; spent: number }[]>`WITH ${people}
        SELECT min(trim(city)) AS city, count(*)::int AS people, (count(*) FILTER (WHERE n > 1))::int AS back, sum(spent)::float8 AS spent
        FROM staged WHERE n > 0 AND trim(city) <> '' GROUP BY lower(trim(city)) ORDER BY 2 DESC, 4 DESC LIMIT 50`,
      this.prisma.$queryRaw<{ id: string; title: string; people: number; fresh: number; came: number; missed: number }[]>`WITH ${firsts}, each AS (
          SELECT event_id, who, min(paid_at) = min(first) AS fresh, (count(*) FILTER (WHERE door = 'came'))::int AS came, (count(*) FILTER (WHERE door = 'missed'))::int AS missed FROM kept GROUP BY 1, 2)
        SELECT e.slug AS id, e.title, count(*)::int AS people, (count(*) FILTER (WHERE fresh))::int AS fresh, sum(came)::int AS came, sum(missed)::int AS missed
        FROM each JOIN events e ON e.id = each.event_id GROUP BY e.id ORDER BY e.starts_at DESC LIMIT 100`,
      this.prisma.$queryRaw<{ month: string; people: number; fresh: number }[]>`WITH ${firsts}, each AS (
          SELECT to_char(paid_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM') AS month, who, min(paid_at) = min(first) AS fresh FROM kept GROUP BY 1, 2)
        SELECT month, count(*)::int AS people, (count(*) FILTER (WHERE fresh))::int AS fresh FROM each GROUP BY month ORDER BY month DESC LIMIT 12`,
      this.prisma.$queryRaw<{ settings: Prisma.JsonValue; promo: Prisma.JsonValue; bookings: number; tickets: number }[]>`WITH ${this.known(organizerId)}, used AS (
          SELECT event_id, x->>'id' AS id, coalesce(x->>'name', '') AS name, count(*)::int AS bookings, coalesce(sum((x->>'tickets')::int), 0)::int AS tickets
          FROM known, jsonb_array_elements(promos) x WHERE status = 'CONFIRMED' GROUP BY 1, 2, 3)
        SELECT e.settings, jsonb_build_object('id', used.id, 'name', used.name) AS promo, bookings, tickets FROM used JOIN events e ON e.id = used.event_id`,
    ]);
    const offers = new Map<string, { name: string; bookings: number; tickets: number }>();
    for (const row of used) {
      const [{ name } = { name: '' }] = this.store.offersOf([row.promo], row.settings);
      const sum = offers.get(name) ?? { name, bookings: 0, tickets: 0 };
      if (name) offers.set(name, { name, bookings: sum.bookings + row.bookings, tickets: sum.tickets + row.tickets });
    }
    return { totals, cities, events, months, offers: [...offers.values()].sort((a, b) => b.bookings - a.bookings).slice(0, 50) };
  }

  /** Every booking of whoever made this one, newest first. */
  async customer(user: AuthUser, bookingId: string) {
    const { organizerId, customer } = await this.store.customerKey(user, bookingId);
    const [found] = await this.prisma.$queryRaw<{ ids: string[] }[]>`WITH ${this.people(organizerId)} SELECT ids FROM people WHERE who = ${customer}`;
    if (!found) throw new NotFoundException('Customer not found');
    return this.store.bookingRows({ id: { in: found.ids } });
  }

  /** Takes a customer's details out of everything of theirs. What was sold, and for how much, stays for the accounts. */
  async erase(user: AuthUser, bookingId: string) {
    this.store.requireAdmin(user);
    const { organizerId, customer } = await this.store.customerKey(user, bookingId);
    await this.prisma.$transaction(async (tx) => {
      // Theirs by the same rule as `people`, unfinished bookings included.
      const theirs = await tx.$queryRaw<{ id: string; open: boolean }[]>`
        SELECT b.id, (b.status = 'REFUND_DUE' OR (b.status = 'CONFIRMED' AND coalesce(s.starts_at, e.starts_at) > now())
          OR (b.status IN ('RESERVED', 'PAYMENT_PENDING', 'PAYMENT_FAILED') AND b.expires_at > now())) AS open
        FROM bookings b JOIN events e ON e.id = b.event_id LEFT JOIN event_slots s ON s.id = b.slot_id
        WHERE e.organizer_id = ${organizerId}::uuid
          AND coalesce(nullif(lower(b.buyer_email), ''), nullif(b.buyer_phone, ''), b.id::text) = ${customer}
        FOR UPDATE OF b`;
      if (theirs.some((row) => row.open)) {
        throw new BadRequestException('They still have a booking to come, or money to get back. Finish that first.');
      }
      const ids = theirs.map((row) => row.id);
      await tx.booking.updateMany({
        where: { id: { in: ids } },
        data: {
          buyerName: 'Removed', buyerEmail: null, buyerPhone: null, buyerAddress: null, buyerCity: null, buyerState: null, buyerPostal: null,
          holdIp: null, wantsNews: null, answers: [], tokenHash: null, tokenCiphertext: null, refundNote: null,
        },
      });
      await tx.$executeRaw`DELETE FROM notifications WHERE payload->>'bookingId' = ANY(${ids})`;
      const paidLists = { contactName: 'Removed', contactPhone: '', contactEmail: '', payToken: null };
      await tx.guestListHold.updateMany({ where: { bookingId: { in: ids } }, data: paidLists });
      await tx.guestList.updateMany({ where: { bookingId: { in: ids } }, data: paidLists });
      await tx.customerNote.deleteMany({ where: { organizerId, customer } });
      if (customer.includes('@')) {
        const email = { equals: customer, mode: 'insensitive' as const };
        await tx.waitlistEntry.deleteMany({ where: { email, event: { organizerId } } });
        await tx.listGuest.updateMany({ where: { email, list: { event: { organizerId } } }, data: { name: 'Removed', email: '' } });
      }
      await tx.auditLog.create({ data: { actorUserId: user.id, action: 'customer.erase', resourceType: 'store', resourceId: bookingId, metadata: { bookings: ids.length } } });
    });
  }

  /** What came in from one day to another, both included and in India time. A refund counts against the day its booking was paid. */
  async report(user: AuthUser, ask: ReportDto) {
    this.store.requireOrganizer(user);
    const organizerId = await this.store.organizerIdFor(user);
    const event = ask.event ? await this.store.requireManagedEvent(user, ask.event) : undefined;
    const some = Prisma.sql`${this.seen(organizerId, event?.id)}, chosen AS (
      SELECT *, (paid_at AT TIME ZONE 'Asia/Kolkata')::date::text AS day FROM seen
      WHERE (paid_at AT TIME ZONE 'Asia/Kolkata')::date BETWEEN ${ask.from}::date AND ${ask.to}::date
    )`;
    const sums = Prisma.sql`(count(*) FILTER (WHERE status = 'CONFIRMED'))::int AS bookings,
      coalesce(sum(people) FILTER (WHERE status = 'CONFIRMED'), 0)::int AS people,
      coalesce(sum(arrived) FILTER (WHERE status = 'CONFIRMED'), 0)::int AS arrived,
      coalesce(sum(total), 0)::float8 AS taken,
      coalesce(sum(total) FILTER (WHERE way = 'online'), 0)::float8 AS online,
      coalesce(sum(total) FILTER (WHERE status = 'REFUNDED'), 0)::float8 AS refunded,
      coalesce(sum(total) FILTER (WHERE status = 'REFUND_DUE'), 0)::float8 AS due,
      coalesce(sum(fee) FILTER (WHERE status = 'CONFIRMED'), 0)::float8 AS fee,
      coalesce(sum(gst) FILTER (WHERE status = 'CONFIRMED'), 0)::float8 AS gst,
      coalesce(sum(less) FILTER (WHERE status = 'CONFIRMED'), 0)::float8 AS discount`;
    type Sums = { bookings: number; people: number; arrived: number; taken: number; online: number; refunded: number; due: number; fee: number; gst: number; discount: number };
    const [totals, days, events, tickets, ways, refunds] = await Promise.all([
      this.prisma.$queryRaw<Sums[]>`WITH ${some} SELECT ${sums} FROM chosen`,
      this.prisma.$queryRaw<(Sums & { day: string })[]>`WITH ${some} SELECT day, ${sums} FROM chosen GROUP BY day ORDER BY day`,
      this.prisma.$queryRaw<(Sums & { id: string; title: string })[]>`WITH ${some} SELECT e.slug AS id, e.title, x.* FROM (SELECT event_id, ${sums} FROM chosen GROUP BY event_id) x JOIN events e ON e.id = x.event_id ORDER BY x.taken DESC, e.title`,
      this.prisma.$queryRaw<{ event: string; name: string; sold: number; taken: number }[]>`WITH ${some}
        SELECT e.title AS event, i.name, sum(i.quantity)::int AS sold, sum(i.total_minor)::float8 AS taken
        FROM chosen JOIN booking_items i ON i.booking_id = chosen.id JOIN events e ON e.id = chosen.event_id WHERE chosen.status = 'CONFIRMED' GROUP BY e.id, e.title, i.name ORDER BY taken DESC, sold DESC LIMIT 200`,
      this.prisma.$queryRaw<{ way: string; bookings: number; taken: number }[]>`WITH ${some} SELECT way, count(*)::int AS bookings, sum(total)::float8 AS taken FROM chosen WHERE way <> '' GROUP BY way ORDER BY taken DESC`,
      this.prisma.$queryRaw<{ code: string; name: string; event: string; eventId: string; total: number; paidAt: Date; state: string }[]>`WITH ${some}
        SELECT chosen.code, chosen.name, e.title AS event, e.slug AS "eventId", chosen.total::float8 AS total, chosen.paid_at AS "paidAt",
          CASE WHEN chosen.status = 'REFUNDED' THEN 'refunded' WHEN refunding THEN 'refunding' ELSE 'refund_due' END AS state
        FROM chosen JOIN events e ON e.id = chosen.event_id WHERE chosen.status IN ('REFUNDED', 'REFUND_DUE') ORDER BY (chosen.status = 'REFUNDED'), chosen.paid_at DESC LIMIT 200`,
    ]);
    return { totals: totals[0], days, events, tickets, ways, refunds };
  }
}
