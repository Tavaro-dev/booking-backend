import { Prisma } from '../generated/prisma/client.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { parseRules } from './offer.js';

/** How many places are taken and left. The only place this is worked out: the booking page, checkout and late payments all ask here. */
type Db = Prisma.TransactionClient | PrismaService;
export type Usage = {
  peoplePaid: number;
  peopleHeld: number;
  revenue: number;
  /** Tickets of each type, and the people they let in. */
  soldByType: Record<string, number>;
  peopleByType: Record<string, number>;
  extras: Record<string, number>;
};
type Type = { id: string; admits: number; quantity: number | null; rules: Prisma.JsonValue };
type Line = { id: string; count: number; admits: number };

/** Bookings called `b` that take places: paid ones, and holds that haven't run out. */
export const takesPlaces = () =>
  Prisma.sql`(b.status = 'CONFIRMED' OR (b.status IN ('RESERVED', 'PAYMENT_PENDING', 'PAYMENT_FAILED') AND b.expires_at > ${new Date()}))`;

/** What is taken on each of these dates, counted by the database. `except` leaves one booking out. */
export async function usageOf(db: Db, slotIds: string[], except?: string): Promise<(slotId: string) => Usage> {
  const rows = slotIds.length
    ? await db.$queryRaw<{ slot: string; kind: 'type' | 'extra' | 'money'; id: string; count: number; paid: number; held: number }[]>`
      WITH live AS (
        SELECT b.id, b.slot_id::text AS slot, b.status = 'CONFIRMED' AS paid, b.total_minor - b.fee_minor AS money, b.extras
        FROM bookings b WHERE b.slot_id = ANY(${slotIds}::uuid[]) AND ${takesPlaces()} AND b.id IS DISTINCT FROM ${except ?? null}::uuid
      )
      SELECT slot, 'type' AS kind, i.ticket_type_id::text AS id, sum(i.quantity)::int AS count,
        coalesce(sum(i.quantity * i.admits) FILTER (WHERE paid), 0)::float8 AS paid,
        coalesce(sum(i.quantity * i.admits) FILTER (WHERE NOT paid), 0)::float8 AS held
      FROM live JOIN booking_items i ON i.booking_id = live.id GROUP BY 1, 3
      UNION ALL
      SELECT slot, 'extra', e->>'id', sum((e->>'count')::int)::int, 0, 0
      FROM live, jsonb_array_elements(CASE WHEN jsonb_typeof(extras) = 'array' THEN extras ELSE '[]' END) e GROUP BY 1, 3
      UNION ALL
      SELECT slot, 'money', '', 0, sum(money)::float8, 0 FROM live WHERE paid GROUP BY 1`
    : [];
  const all = new Map<string, Usage>();
  const of = (slotId: string) => {
    const known = all.get(slotId) ?? { peoplePaid: 0, peopleHeld: 0, revenue: 0, soldByType: {}, peopleByType: {}, extras: {} };
    all.set(slotId, known);
    return known;
  };
  for (const row of rows) {
    const usage = of(row.slot);
    if (row.kind === 'money') {
      usage.revenue = row.paid;
    } else if (row.kind === 'extra') {
      usage.extras[row.id] = row.count;
    } else {
      usage.soldByType[row.id] = row.count;
      usage.peopleByType[row.id] = row.paid + row.held;
      usage.peoplePaid += row.paid;
      usage.peopleHeld += row.held;
    }
  }
  return of;
}

/** How many tickets each of these dates has, and how many of them have come in. */
export async function ticketsIn(db: Db, slotIds: string[]): Promise<(slotId: string) => { arrived: number; sold: number }> {
  const rows = slotIds.length
    ? await db.$queryRaw<{ slot: string; sold: number; arrived: number }[]>`
      SELECT b.slot_id::text AS slot, count(*)::int AS sold, count(t.checked_in_at)::int AS arrived
      FROM bookings b JOIN tickets t ON t.booking_id = b.id
      WHERE b.slot_id = ANY(${slotIds}::uuid[]) AND b.status = 'CONFIRMED' GROUP BY 1`
    : [];
  const all = new Map(rows.map((row) => [row.slot, { arrived: row.arrived, sold: row.sold }]));
  return (slotId) => all.get(slotId) ?? { arrived: 0, sold: 0 };
}

/** What is left: places for people on the date, tickets of a type (Infinity without a limit), and places for people in its section. */
export function leftOf(usage: Usage, capacity: number, types: Type[]) {
  const all = types.map((type) => ({ ...type, rules: parseRules(type.rules) }));
  const sectionOf = (id: string) => {
    const rules = all.find((type) => type.id === id)?.rules;
    return rules?.section && rules.places !== null ? { name: rules.section, places: rules.places } : undefined;
  };
  const inSection = (name: string) => all.filter((type) => type.rules.section === name).map((type) => type.id);
  return {
    people: capacity - usage.peoplePaid - usage.peopleHeld,
    tickets: (id: string) => (all.find((type) => type.id === id)?.quantity ?? Infinity) - (usage.soldByType[id] ?? 0),
    section: (id: string) => {
      const section = sectionOf(id);
      if (!section) return { ids: [id], people: Infinity };
      const ids = inSection(section.name);
      return { ids, people: section.places - ids.reduce((n, type) => n + (usage.peopleByType[type] ?? 0), 0) };
    },
  };
}

/** Whether all of this still fits on the date. */
export function fits(
  usage: Usage,
  capacity: number,
  types: Type[],
  lines: Line[],
  extras: { id: string; count: number }[],
  addons: { id: string; quantity: number }[],
): boolean {
  const left = leftOf(usage, capacity, types);
  const people = (ids?: string[]) => lines.filter((line) => !ids || ids.includes(line.id)).reduce((n, line) => n + line.count * line.admits, 0);
  return (
    people() <= left.people &&
    extras.every((extra) => {
      const addon = addons.find((row) => row.id === extra.id);
      return !addon || (usage.extras[extra.id] ?? 0) + extra.count <= addon.quantity;
    }) &&
    lines.every((line) => {
      const section = left.section(line.id);
      const same = lines.filter((other) => other.id === line.id).reduce((n, other) => n + other.count, 0);
      return same <= left.tickets(line.id) && people(section.ids) <= section.people;
    })
  );
}
