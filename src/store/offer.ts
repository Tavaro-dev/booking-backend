/** Dashboard event settings, ticket rules, and cart pricing. Server is authoritative. */
import { createHash } from 'node:crypto';
import { isDay } from './checks.js';

export const MAX_TICKETS = 10;
export const HOLD_MINUTES = 10;

export type TicketRules = {
  key: string;
  from: string;
  to: string;
  donation: boolean;
  hidden: boolean;
  min: number;
  max: number;
  fee: boolean;
  gst: boolean;
  showEnd: boolean;
  section: string;
  places: number | null;
  note: string;
};

export type Question = {
  id: string;
  text: string;
  kind: 'short' | 'long' | 'one' | 'many' | 'yesno' | 'number' | 'date' | 'agree';
  choices: string[];
  required: boolean;
  when: 'before' | 'after';
  to: string[] | null;
};

export type Promo = {
  id: string;
  kind: 'code' | 'standard' | 'quantity' | 'bxgy';
  name: string;
  unit: 'percent' | 'amount';
  off: number;
  minTickets: number;
  get: number;
  pay: number;
  limit: number | null;
  reveal: boolean;
  on: string[] | null;
  from: string;
  to: string;
};

export type Addon = {
  id: string;
  name: string;
  description: string;
  note: string;
  price: number;
  quantity: number;
  min: number;
  max: number;
  needs: string;
  from: string;
  to: string;
};

export type Donation = {
  id: string;
  name: string;
  description: string;
  amount: number;
  fixed: boolean;
  from: string;
  to: string;
};

export type Settings = {
  access: 'public' | 'link' | 'password';
  password: string;
  organizer: string;
  kind: string;
  tags: string[];
  pin: boolean;
  refundDays?: number | null;
  link: string;
  showLeft: boolean;
  button: 'Book tickets' | 'Reserve a spot';
  endedNote: string;
  gstin: string;
  gstRate: number;
  gstMode: 'add' | 'include';
  gstExempt: boolean;
  minutes: number;
  formNote: string;
  each: boolean;
  questions: Question[];
  canEdit: boolean;
  done: string;
  addons: Addon[];
  donations: Donation[];
  promos: Promo[];
  waitlist: WaitRules;
};

/** When people can wait for a sold-out ticket. `on`: the keys of the tickets with their own list, or null for one list once the date is full. */
export type WaitRules = {
  open: boolean;
  on: string[] | null;
  auto: boolean;
  minutes: number;
  most: number | null;
  each: number;
  phone: boolean;
  joined: string;
  offered: string;
};

export type Answer = { id: string; n: number; question: string; value: string };
export type Chosen = { id: string; count: number; amount?: number };
export type Sums = {
  lines: { id: string; price: number; discount: number; promo: string; /** How many of the tickets it is taken off. */ covers: number }[];
  extras: { id: string; name: string; price: number; count: number }[];
  discount: number;
  fee: number;
  gst: number;
  total: number;
};

const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

const str = (value: unknown, fallback = '') =>
  typeof value === 'string' ? value : fallback;
const num = (value: unknown, fallback = 0) =>
  typeof value === 'number' && Number.isFinite(value) ? value : fallback;
const bool = (value: unknown, fallback = false) =>
  typeof value === 'boolean' ? value : fallback;
const list = (value: unknown) => (Array.isArray(value) ? value : []);

export function parseRules(value: unknown): TicketRules {
  const row = asRecord(value);
  const places = row.places;
  return {
    key: str(row.key).slice(0, 40),
    from: str(row.from),
    to: str(row.to),
    donation: bool(row.donation),
    hidden: bool(row.hidden),
    min: Math.min(MAX_TICKETS, Math.max(1, num(row.min, 1))),
    max: Math.min(MAX_TICKETS, Math.max(1, num(row.max, MAX_TICKETS))),
    fee: bool(row.fee),
    gst: row.gst !== false, // missing means GST is on; checkout still needs a rate
    showEnd: bool(row.showEnd),
    section: str(row.section).slice(0, 50),
    places: typeof places === 'number' && places >= 1 ? places : null,
    note: str(row.note).slice(0, 500),
  };
}

export function parseSettings(value: unknown): Settings {
  const row = asRecord(value);
  const access = row.access === 'link' || row.access === 'password' ? row.access : 'public';
  const button = row.button === 'Reserve a spot' ? 'Reserve a spot' : 'Book tickets';
  const minutes = Math.min(60, Math.max(5, num(row.minutes, HOLD_MINUTES)));
  return {
    access,
    password: str(row.password).slice(0, 300),
    organizer: str(row.organizer).slice(0, 120),
    kind: str(row.kind).slice(0, 60),
    tags: list(row.tags).filter((item): item is string => typeof item === 'string').slice(0, 10),
    pin: bool(row.pin),
    refundDays:
      row.refundDays === null
        ? null
        : typeof row.refundDays === 'number'
          ? row.refundDays
          : undefined,
    link: str(row.link).slice(0, 500),
    showLeft: bool(row.showLeft),
    button,
    endedNote: str(row.endedNote).slice(0, 300),
    gstin: str(row.gstin).slice(0, 20),
    gstRate: Math.min(40, Math.max(0, num(row.gstRate))),
    gstMode: row.gstMode === 'include' ? 'include' : 'add',
    gstExempt: bool(row.gstExempt),
    minutes,
    formNote: str(row.formNote).slice(0, 1000),
    each: bool(row.each),
    questions: list(row.questions).map((item) => {
      const q = asRecord(item);
      const kind = str(q.kind, 'short') as Question['kind'];
      return {
        id: str(q.id).slice(0, 40),
        text: str(q.text).slice(0, 300),
        kind,
        choices: list(q.choices).filter((c): c is string => typeof c === 'string'),
        required: bool(q.required),
        when: q.when === 'after' ? 'after' : 'before',
        to: Array.isArray(q.to) ? q.to.filter((c): c is string => typeof c === 'string') : null,
      };
    }),
    canEdit: bool(row.canEdit),
    done: str(row.done).slice(0, 2000),
    addons: list(row.addons).map((item) => {
      const a = asRecord(item);
      return {
        id: str(a.id).slice(0, 40),
        name: str(a.name).slice(0, 60),
        description: str(a.description).slice(0, 300),
        note: str(a.note).slice(0, 300),
        price: Math.max(0, num(a.price)),
        quantity: Math.max(0, num(a.quantity)),
        min: Math.max(1, num(a.min, 1)),
        max: Math.max(1, num(a.max, MAX_TICKETS)),
        needs: str(a.needs).slice(0, 40),
        from: str(a.from),
        to: str(a.to),
      };
    }),
    donations: list(row.donations).map((item) => {
      const d = asRecord(item);
      return {
        id: str(d.id).slice(0, 40),
        name: str(d.name).slice(0, 60),
        description: str(d.description).slice(0, 300),
        amount: Math.max(100, num(d.amount, 100)),
        fixed: bool(d.fixed),
        from: str(d.from),
        to: str(d.to),
      };
    }),
    promos: list(row.promos).map((item) => {
      const p = asRecord(item);
      const kind = str(p.kind, 'standard') as Promo['kind'];
      return {
        id: str(p.id).slice(0, 40),
        kind,
        name: str(p.name).slice(0, 60),
        unit: p.unit === 'amount' ? 'amount' : 'percent',
        off: Math.max(0, num(p.off)),
        minTickets: Math.max(1, num(p.minTickets, 1)),
        get: Math.max(1, num(p.get, 1)),
        pay: Math.max(1, num(p.pay, 1)),
        limit: typeof p.limit === 'number' ? p.limit : null,
        reveal: bool(p.reveal),
        on: Array.isArray(p.on) ? p.on.filter((c): c is string => typeof c === 'string') : null,
        from: str(p.from),
        to: str(p.to),
      };
    }),
    waitlist: parseWait(row.waitlist),
  };
}

export function parseWait(value: unknown): WaitRules {
  const w = asRecord(value);
  return {
    open: bool(w.open),
    on: Array.isArray(w.on) ? w.on.filter((c): c is string => typeof c === 'string') : null,
    auto: bool(w.auto, true),
    minutes: Math.min(10_080, Math.max(15, Math.round(num(w.minutes, 180)))),
    most: typeof w.most === 'number' && w.most >= 1 ? Math.floor(w.most) : null,
    each: Math.min(MAX_TICKETS, Math.max(1, Math.floor(num(w.each, 1)))),
    phone: bool(w.phone),
    joined: str(w.joined).slice(0, 500),
    offered: str(w.offered).slice(0, 500),
  };
}

export const publicSettings = (s: Settings): Settings => ({
  ...s,
  password: '',
  link: '',
  done: '',
  addons: s.addons.map((a) => ({ ...a, note: '' })),
  promos: s.promos
    .filter((p) => p.kind !== 'code')
    .map((p) => ({ ...p, name: '', limit: null })),
  waitlist: { ...s.waitlist, joined: '', offered: '' },
});

export const indiaNow = () =>
  new Date(Date.now() + 5.5 * 3_600_000).toISOString().slice(0, 16);

export const saleState = (x: { from: string; to: string }, now: string) =>
  x.from && x.from > now ? 'later' : x.to && x.to <= now ? 'ended' : 'live';

/** The booking fee and the GST on it, in percent. */
export type FeeRate = { percent: number; gst: number };
export const FEE: FeeRate = { percent: 2, gst: 18 };
/** Money the team takes themselves never passes through Razorpay, so it has no fee. */
export const NO_FEE: FeeRate = { percent: 0, gst: 0 };
const feeOn = (amount: number, rate: FeeRate) => Math.round(amount * (rate.percent / 100) * (1 + rate.gst / 100));

function off(p: Promo, price: number, count: number): number {
  if (p.kind === 'bxgy') {
    return price * Math.floor(count / p.get) * Math.max(0, p.get - p.pay);
  }
  const one = Math.min(
    price,
    p.unit === 'percent'
      ? Math.round((price * Math.min(p.off, 100)) / 100)
      : p.off,
  );
  return one * (p.kind === 'quantity' ? Math.max(0, count - p.minTickets + 1) : count);
}

function gstOn(
  net: number,
  count: number,
  admits: number,
  on: boolean,
  s: Pick<Settings, 'gstRate' | 'gstMode' | 'gstExempt'>,
): number {
  const rate = s.gstRate / 100;
  if (!on || !(rate > 0) || !(net > 0) || count < 1) return 0;
  if (s.gstExempt && net / count / Math.max(1, admits) <= 50_000) return 0;
  if (s.gstMode === 'include') return net - Math.round(net / (1 + rate));
  return Math.round(net * rate);
}

export function priceCart(
  tickets: {
    id: string;
    price: number;
    count: number;
    amount?: number;
    admits?: number;
    rules: TicketRules;
  }[],
  chosen: Chosen[],
  s: Pick<Settings, 'addons' | 'donations' | 'promos' | 'gstRate' | 'gstMode' | 'gstExempt'>,
  code: string,
  now: string,
  left: Record<string, number> = {},
  rate: FeeRate = FEE,
): Sums {
  const room = { ...left };
  const usable = s.promos.filter(
    (p) =>
      saleState(p, now) === 'live' &&
      (p.kind !== 'code' ||
        (!!code && p.name.toUpperCase() === code.trim().toUpperCase())),
  );
  const lines = tickets.map((t) => {
    if (t.rules.donation) {
      return {
        id: t.id,
        price: Math.max(t.price, t.amount ?? t.price),
        discount: 0,
        promo: '',
        covers: 0,
      };
    }
    const best = usable
      .filter(
        (p) =>
          (!p.on || p.on.includes(t.rules.key)) &&
          (room[p.id] ?? Infinity) > 0,
      )
      // An offer with fewer uses left than tickets is taken off as many as it still covers.
      .map((p) => {
        const covers = Math.min(t.count, room[p.id] ?? Infinity);
        return { id: p.id, covers, off: off(p, t.price, covers) };
      })
      .filter((x) => x.off > 0)
      .sort((a, b) => b.off - a.off)[0];
    if (best && best.id in room) room[best.id] -= best.covers;
    return {
      id: t.id,
      price: t.price,
      discount: best?.off ?? 0,
      promo: best?.id ?? '',
      covers: best?.covers ?? 0,
    };
  });
  const extras = chosen
    .filter((c) => c.count > 0)
    .flatMap((c) => {
      const a = s.addons.find((x) => x.id === c.id);
      if (a) return [{ id: a.id, name: a.name, price: a.price, count: c.count }];
      const d = s.donations.find((x) => x.id === c.id);
      return d
        ? [
            {
              id: d.id,
              name: d.name,
              price: d.fixed ? d.amount : Math.max(100, c.amount ?? d.amount),
              count: 1,
            },
          ]
        : [];
    });
  const net = lines.map((l, i) => l.price * tickets[i].count - l.discount);
  const sum = (items: number[]) => items.reduce((a, b) => a + b, 0);
  const added = sum(extras.map((x) => x.price * x.count));
  const gstEach = tickets.map((t, i) =>
    gstOn(net[i], t.count, t.admits ?? 1, t.rules.gst, s),
  );
  const gst = sum(gstEach);
  const gstAdded = s.gstMode === 'add' ? gst : 0;
  const base = sum(
    net.map((n, i) =>
      tickets[i].rules.fee ? n + (s.gstMode === 'add' ? gstEach[i] : 0) : 0,
    ),
  );
  const fee = feeOn(base + (tickets.some((t) => t.rules.fee) ? added : 0), rate);
  return {
    lines,
    extras,
    fee,
    gst,
    discount: sum(lines.map((l) => l.discount)),
    total: sum(net) + gstAdded + added + fee,
  };
}

export function asked(
  s: Pick<Settings, 'questions' | 'each'>,
  tickets: { key: string; count: number }[],
  when: Question['when'],
) {
  return s.questions
    .filter((q) => q.when === when)
    .flatMap((q) => {
      const about = tickets
        .filter((t) => !q.to || q.to.includes(t.key))
        .reduce((n, t) => n + t.count, 0);
      const of = about && !s.each ? 1 : about;
      return Array.from({ length: of }, (_, n) => ({ q, n, of }));
    });
}

export function readAnswers(
  listAsked: ReturnType<typeof asked>,
  given: { id: string; n: number; value: string }[],
): Answer[] | string {
  const out: Answer[] = [];
  for (const { q, n } of listAsked) {
    const value = given.find((a) => a.id === q.id && a.n === n)?.value.trim() ?? '';
    if (!value) {
      if (q.required) return `Please answer: ${q.text}`;
      continue;
    }
    const picked = q.kind === 'many' ? value.split('\n') : [value];
    const from =
      q.kind === 'yesno'
        ? ['Yes', 'No']
        : q.kind === 'agree'
          ? ['Yes']
          : q.kind === 'one' || q.kind === 'many'
            ? q.choices
            : null;
    if (from && picked.some((p) => !from.includes(p))) {
      return `Please choose from the list: ${q.text}`;
    }
    if (q.kind === 'number' && !Number.isFinite(Number(value))) {
      return `Please enter a number: ${q.text}`;
    }
    if (q.kind === 'date' && !isDay(value)) {
      return `Please choose a date: ${q.text}`;
    }
    out.push({ id: q.id, n, question: q.text, value: picked.join(', ') });
  }
  return out;
}

export function isLive(goesLiveAt: Date | null | undefined) {
  return !goesLiveAt || goesLiveAt.getTime() <= Date.now();
}

/** Browser pass from the stored hash, so a new password ends every old pass. */
export const passFor = (hash: string) =>
  createHash('sha256').update(`event pass ${hash}`).digest('hex');
