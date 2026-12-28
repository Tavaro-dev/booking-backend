import { BUYER, day, openStore, promo, ticket, utc, type Kit } from './store-kit.js';

const buyer = (name: string, email: string, phone = '9000000001') => ({ buyer: { ...BUYER, name, email, phone } });
const today = day(0).slice(0, 10);

describe('Bookings a page at a time, customers and reports (e2e)', () => {
  let kit: Kit;
  let event: Awaited<ReturnType<Kit['publish']>>;
  beforeAll(async () => {
    kit = await openStore();
    event = await kit.publish({ startsAt: [day(20), day(21)], tickets: [ticket('Gold', 50_000), ticket('Pair', 80_000, { admits: 2 }), ticket('Free', 0)], capacity: 40 });
    await kit.buy(event, buyer('Zed One', 'ZED@example.com', '+91 90000 12345'));
    await kit.buy(event, { ...buyer('Zed Uno', 'zed@example.com'), slotId: event.slots[1], items: [{ ticketTypeId: event.tickets[1], count: 1 }] });
    const back = await kit.buy(event, buyer('Yan Two', 'yan@example.com'));
    await kit.buy(event, { ...buyer('Yan Two', 'yan@example.com'), items: [{ ticketTypeId: event.tickets[2], count: 1 }] });
    await kit.prisma.booking.update({ where: { code: back.code }, data: { status: 'REFUND_DUE' } });
    await kit.hold(event, buyer('Unpaid', 'unpaid@example.com')); // never shown
  });
  afterAll(() => kit?.close());
  const get = (path: string, ask: Record<string, string | number> = {}, status?: number, as = kit.organizer) =>
    kit.call('get', `/store/manage/${path}?${new URLSearchParams(Object.entries(ask).map(([k, v]) => [k, String(v)]))}`, { as, status });
  const page = (ask = {}) => get(`events/${event.id}/bookings/page`, ask);

  it('gives one page with the counts of all', async () => {
    const got = await page({ per: 2 });
    expect(got).toMatchObject({ total: 4, page: 0, sums: { paid: 3, refund_due: 1, refunded: 0, people: 4, week: 4, taken: 130_000, direct: 0, due: 1, owed: 50_000 } });
    expect(got.rows).toHaveLength(2);
    const rest = await page({ per: 2, page: 1 });
    const all = await get(`events/${event.id}/bookings`);
    expect([...got.rows, ...rest.rows].map((x: any) => x.code)).toEqual(all.map((x: any) => x.code)); // the same bookings, in the same order
    expect((await page({ per: 2, page: 9 })).page).toBe(1); // past the end
  });

  it('searches as the page did, by phone however it is typed', async () => {
    const names = async (q: string) => (await page({ q })).rows.map((x: any) => x.name);
    expect(await names('090000 12345')).toEqual(['Zed One']);
    expect(await names('zed@')).toHaveLength(2);
    expect(await names('pair')).toEqual(['Zed Uno']);
    expect(await names("%' OR 1=1 --")).toEqual([]);
    expect(await names('unpaid')).toEqual([]);
  });

  it('filters by status and date', async () => {
    expect((await page({ status: 'refund_due' })).rows).toMatchObject([{ name: 'Yan Two', status: 'refund_due' }]);
    const second = await page({ at: utc(day(21)) });
    expect(second.rows).toMatchObject([{ name: 'Zed Uno' }]);
    expect(second.dates).toEqual([{ at: utc(day(20)), people: 2, arrived: 0 }, { at: utc(day(21)), people: 2, arrived: 0 }]);
    await get(`events/${event.id}/bookings/page`, { status: 'nonsense' }, 400);
    await get(`events/${event.id}/bookings/page`, { per: 5000 }, 400);
    await get('bookings/page', {}, 403, kit.gate);
    expect((await get('bookings/page', { q: event.payload.event.title })).total).toBe(0); // the event is chosen, not searched
  });

  it('counts a refund on its way as nothing to do', async () => {
    const booking = await kit.prisma.booking.findFirstOrThrow({ where: { eventId: event.eventId, status: 'REFUND_DUE' }, include: { payments: true } });
    const refund = await kit.prisma.refund.create({ data: { bookingId: booking.id, paymentId: booking.payments[0].id, amountMinor: booking.totalMinor, status: 'PROCESSING' } });
    expect((await page()).sums).toMatchObject({ refund_due: 1, due: 0, owed: 0 });
    expect((await get('events')).find((x: any) => x.id === event.id)).toMatchObject({ refundsDue: 0, sold: 4 });
    await kit.prisma.refund.delete({ where: { id: refund.id } });
    expect((await get('events')).find((x: any) => x.id === event.id).refundsDue).toBe(1);
  });

  it('puts one person together, however they typed their email', async () => {
    const got = await get('customers', { q: 'zed', sort: 'often' });
    expect(got.order).toHaveLength(1);
    expect(got.rows).toHaveLength(2);
    expect(got.found).toEqual({ back: 1, once: 0, quiet: 0, none: 0 });
    expect(got.all.back).toBeGreaterThanOrEqual(1);
    const mine = await get(`customers/${got.rows[0].id}`);
    expect(mine.map((x: any) => x.name)).toEqual(['Zed Uno', 'Zed One']); // newest first, and nobody else's
    expect((await get('customers', { q: 'yan', group: 'once' })).rows).toHaveLength(2);
    await get('customers', {}, 403, kit.gate);
    await get(`customers/${event.eventId}`, {}, 404);
  });

  it('adds up the money and the people', async () => {
    const got = await get('report', { from: today, to: today, event: event.id });
    expect(got.totals).toMatchObject({ bookings: 3, people: 4, taken: 180_000, online: 180_000, due: 50_000, refunded: 0 });
    expect(got.days).toMatchObject([{ day: today, bookings: 3 }]);
    expect(got.events).toMatchObject([{ id: event.id, taken: 180_000 }]);
    expect(got.tickets).toMatchObject([{ name: 'Pair', sold: 1, taken: 80_000 }, { name: 'Gold', sold: 1, taken: 50_000 }, { name: 'Free', sold: 1, taken: 0 }]);
    expect(got.ways).toEqual([{ way: 'online', bookings: 3, taken: 180_000 }]);
    expect(got.refunds).toMatchObject([{ name: 'Yan Two', state: 'refund_due', total: 50_000 }]);
    expect((await get('report', { from: '2020-01-01', to: '2020-02-01', event: event.id })).totals).toMatchObject({ bookings: 0, taken: 0 });
    await get('report', { from: '2026-02-31', to: today }, 400);
    await get('report', { from: today, to: today }, 403, kit.gate);
  });
});

/** What guests gave us, and what the team needs to see of it. */
describe('Everything collected with a booking (e2e)', () => {
  let kit: Kit;
  let event: Awaited<ReturnType<Kit['publish']>>;
  beforeAll(async () => {
    kit = await openStore();
    event = await kit.publish({
      startsAt: [day(20)], capacity: 60, tickets: [ticket('Gold', 50_000), ticket('Silver', 20_000)],
      settings: { promos: [promo('c', { kind: 'code', name: 'FRIENDS', off: 20 })] },
    });
  });
  afterAll(() => kit?.close());
  const page = (ask: Record<string, string> = {}, as = kit.organizer, status?: number) =>
    kit.call('get', `/store/manage/events/${event.id}/bookings/page?${new URLSearchParams(ask)}`, { as, status });
  const unfinished = (ask = {}) => page({ status: 'unfinished', ...ask });
  const names = (got: any) => got.rows.map((x: any) => x.name);
  const runOut = (code: string) => kit.prisma.booking.update({ where: { code }, data: { expiresAt: new Date(Date.now() - 1000) } });
  const leave = async (name: string, email: string, more = {}) => {
    const held = await kit.hold(event, { ...buyer(name, email), ...more });
    await runOut(held.code);
    return held;
  };

  it('lists a guest who left without paying, with all they filled in', async () => {
    const held = await leave('Left Lata', 'Lata@example.com');
    const got = await unfinished();
    expect(got).toMatchObject({ total: 1, sums: { unfinished: 1, paid: 0 } });
    expect(got.rows[0]).toMatchObject({ code: held.code, status: 'unfinished', name: 'Left Lata', phone: '9000000001', address: BUYER.address, city: BUYER.city, postal: BUYER.postal, tickets: 'Gold × 1', total: 50_000 });
    expect(await page()).toMatchObject({ total: 0, sums: { unfinished: 1 } }); // never among the real bookings
    expect(names(await unfinished({ q: 'lata@' }))).toEqual(['Left Lata']);
    expect(names(await unfinished({ q: 'nobody' }))).toEqual([]);
    await page({ status: 'unfinished' }, kit.gate, 403);
  });

  it('leaves out anyone still paying, who booked after all, or tried again', async () => {
    await kit.hold(event, buyer('Paying Now', 'now@example.com'));
    await leave('Came Back', 'back@example.com');
    await kit.buy(event, buyer('Came Back', 'BACK@example.com'));
    expect(names(await unfinished())).toEqual(['Left Lata']);
    await leave('Twice', 'twice@example.com');
    await leave('Twice Again', 'twice@example.com');
    expect(names(await unfinished({ q: 'twice' }))).toEqual(['Twice Again']);
    const third = await kit.hold(event, buyer('Twice Now', 'twice@example.com')); // paying at this moment
    expect(names(await unfinished({ q: 'twice' }))).toEqual([]);
    await runOut(third.code);
    expect(names(await unfinished({ q: 'twice' }))).toEqual(['Twice Now']);
  });

  it('leaves out old ones, and those whose money did arrive', async () => {
    const old = await leave('Long Ago', 'old@example.com');
    await kit.prisma.booking.update({ where: { code: old.code }, data: { createdAt: new Date(Date.now() - 31 * 86_400_000) } });
    const late = await leave('Paid Late', 'late@example.com');
    const { id } = await kit.prisma.booking.findUniqueOrThrow({ where: { code: late.code } });
    await kit.prisma.payment.deleteMany({ where: { bookingId: id } });
    await kit.prisma.payment.create({ data: { bookingId: id, provider: 'RAZORPAY', providerOrderId: `order_${late.code}`, amountMinor: 50_000, status: 'CAPTURED' } });
    expect(names(await unfinished({ q: 'old@' }))).toEqual([]);
    expect(names(await unfinished({ q: 'late@' }))).toEqual([]);
  });

  it('leaves out what the team held for someone, as that is under unpaid', async () => {
    const at = `/store/manage/events/${event.id}/guest-lists`;
    await kit.call('post', at, { as: kit.organizer, body: { do: 'paid', slotId: event.slots[0], items: [{ ticketTypeId: event.tickets[0], quantity: 1, unitPriceMinor: 50_000 }], contactName: 'Caller', contactPhone: '9000000009', contactEmail: 'caller@example.com', payHours: 1, collect: false } });
    await kit.prisma.booking.updateMany({ where: { eventId: event.eventId, buyerEmail: 'caller@example.com' }, data: { expiresAt: new Date(Date.now() - 1000) } });
    expect(names(await unfinished({ q: 'caller' }))).toEqual([]);
  });

  it('names the code that was used, also after it is renamed or deleted', async () => {
    const got = await kit.buy(event, { ...buyer('Code Chitra', 'chitra@example.com'), code: 'FRIENDS', items: [{ ticketTypeId: event.tickets[0], count: 2 }] });
    const offers = async () => (await page({ q: got.code })).rows[0].offers;
    expect(await offers()).toEqual([{ name: 'FRIENDS', tickets: 2 }]);
    await kit.prisma.event.update({ where: { id: event.eventId }, data: { settings: {} } });
    expect(await offers()).toEqual([{ name: 'FRIENDS', tickets: 2 }]);
    await kit.prisma.booking.update({ where: { code: got.code }, data: { promos: [{ id: 'gone', tickets: 1 }] } }); // from before names were kept
    expect(await offers()).toEqual([{ name: 'An offer since deleted', tickets: 1 }]);
  });

  it('says when each ticket came in, and who let it in', async () => {
    const got = await kit.buy(event, { ...buyer('Early Esha', 'esha@example.com'), items: [{ ticketTypeId: event.tickets[1], count: 2 }] });
    const row = async () => (await page({ q: got.code })).rows[0];
    expect((await row()).arrivals).toEqual([]);
    const tickets = await kit.prisma.ticket.findMany({ where: { booking: { code: got.code } }, orderBy: { position: 'asc' } });
    const gate = await kit.prisma.user.findUniqueOrThrow({ where: { email: 'gate@booking.local' } });
    const at = new Date();
    await kit.prisma.ticket.update({ where: { id: tickets[1].id }, data: { status: 'CHECKED_IN', checkedInAt: at, checkedInBy: gate.id } });
    expect((await row()).arrivals).toEqual([{ ticket: 'Silver', position: 2, at: at.toISOString(), by: `${gate.firstName} ${gate.lastName}`.trim() }]);
  });
});

/** Getting to know customers: who comes, what they like, and whether they want news. */
describe('Knowing the customers (e2e)', () => {
  let kit: Kit;
  let past: Awaited<ReturnType<Kit['publish']>>;
  let next: Awaited<ReturnType<Kit['publish']>>;
  const tag = `k${Date.now()}`;
  const mail = (name: string) => `${name}@${tag}.example.com`;
  const who = (name: string, more = {}) => ({ buyer: { ...BUYER, name, email: mail(name), ...more } });
  const get = (path: string, ask: Record<string, string | number> = {}, status?: number, as = kit.organizer) =>
    kit.call('get', `/store/manage/${path}?${new URLSearchParams(Object.entries(ask).map(([k, v]) => [k, String(v)]))}`, { as, status });
  /** The names of who is found, among this test's own guests. */
  const names = async (ask = {}) => (await get('customers', { q: tag, sort: 'name', ...ask })).rows.map((x: any) => x.name).sort();
  const idOf = async (name: string) => (await get('customers', { q: mail(name) })).order[0][0] as string;
  const about = async (name: string) => get(`customers/${await idOf(name)}/about`);

  beforeAll(async () => {
    kit = await openStore();
    past = await kit.publish({ startsAt: [day(5)], capacity: 40, tickets: [ticket('Gold', 50_000)], settings: { promos: [promo('c', { kind: 'code', name: 'FRIENDS', off: 20 })] } });
    next = await kit.publish({ startsAt: [day(30)], capacity: 40, tickets: [ticket('Gold', 90_000)] });
    const came = await kit.buy(past, { ...who('ann', { city: ' Pune ', news: true }), code: 'FRIENDS' });
    await kit.buy(past, who('bob', { city: 'pune', news: false }));
    await kit.buy(next, who('ann', { city: 'Pune' })); // the team's own form: nobody asked about news
    await kit.buy(next, who('cat', { city: `Kochi ${tag}` }));
    await kit.prisma.ticket.updateMany({ where: { bookingId: came.id }, data: { checkedInAt: new Date() } });
    await kit.prisma.eventSlot.updateMany({ where: { eventId: past.eventId }, data: { startsAt: new Date(Date.now() - 2 * 86_400_000) } });
  });
  afterAll(() => kit?.close());

  it('narrows the list down', async () => {
    expect(await names()).toEqual(['ann', 'ann', 'bob', 'cat']);
    expect(await names({ event: past.id })).toEqual(['ann', 'ann', 'bob']); // with all of their bookings
    expect(await names({ event: 'no-such-event' })).toEqual([]);
    expect(await names({ city: 'PUNE' })).toEqual(['ann', 'ann', 'bob']);
    expect(await names({ min: 900 })).toEqual(['ann', 'ann', 'cat']);
    expect(await names({ from: today, to: today })).toHaveLength(4);
    expect(await names({ to: '2020-01-01' })).toEqual([]);
    expect(await names({ habit: 'came' })).toEqual(['ann', 'ann']);
    expect(await names({ habit: 'missed' })).toEqual(['bob']);
    expect(await names({ habit: 'offer' })).toEqual(['ann', 'ann']);
    expect(await names({ habit: 'news' })).toEqual(['ann', 'ann']);
    expect(await names({ city: 'pune', habit: 'missed', min: 900 })).toEqual([]); // all at once
    for (const wrong of <Record<string, string | number>[]>[{ habit: 'x' }, { min: -1 }, { from: '2026-02-31' }]) await get('customers', wrong, 400);
  });

  it('says for each person whether they come, use offers and want news', async () => {
    const got = await get('customers', { q: tag, sort: 'name' });
    expect(got.about).toEqual([
      { came: 1, missed: 0, deals: 1, news: true, labels: [] },
      { came: 0, missed: 1, deals: 0, news: false, labels: [] },
      { came: 0, missed: 0, deals: 0, news: null, labels: [] }, // never asked
    ]);
    expect(got.choices.events.map((x: any) => x.id)).toEqual(expect.arrayContaining([past.id, next.id]));
    expect(got.choices.cities.filter((x: string) => x.toLowerCase() === 'pune')).toHaveLength(1);
  });

  it('counts nobody as missing where the door was never used', async () => {
    await kit.prisma.ticket.updateMany({ where: { booking: { eventId: past.eventId } }, data: { checkedInAt: null } });
    expect(await about('bob')).toMatchObject({ came: 0, missed: 0 });
    await kit.prisma.ticket.updateMany({ where: { booking: { eventId: past.eventId, buyerEmail: mail('ann') } }, data: { checkedInAt: new Date() } });
    expect(await about('bob')).toMatchObject({ missed: 1 });
  });

  it("keeps the team's labels, one for each word however it is typed", async () => {
    const [ann, bob, vip] = [await idOf('ann'), await idOf('bob'), `VIP ${tag}`];
    const label = (id: string, labels: string[], status?: number, as = kit.organizer) => kit.call('put', `/store/manage/customers/${id}/labels`, { as, body: { labels }, status });
    await label(ann, [`  VIP   ${tag} `, vip.toLowerCase(), '', 'Press']);
    await label(bob, [vip.toLowerCase()]);
    expect((await about('ann')).labels).toHaveLength(2);
    expect((await about('bob')).labels).toEqual((await about('ann')).labels.filter((x: string) => x !== 'Press'));
    const [shown] = (await about('bob')).labels;
    expect(await names({ label: shown })).toEqual(['ann', 'ann', 'bob']);
    // A note and the labels don't wipe each other out.
    await kit.call('put', `/store/manage/bookings/${ann}/customer-note`, { as: kit.organizer, body: { note: 'Front row' } });
    await kit.call('put', `/store/manage/bookings/${ann}/customer-note`, { as: kit.organizer, body: { note: '' } });
    expect((await about('ann')).labels).toHaveLength(2);
    await label(ann, []);
    expect((await about('ann')).labels).toEqual([]);
    await label(ann, ['x'.repeat(31)], 400);
    await label(ann, Array.from({ length: 11 }, (_, i) => `l${i}`), 400);
    await label(ann, ['VIP'], 403, kit.gate);
  });

  it('shows where customers come from and what brings them back', async () => {
    const got = await get('customers/insights');
    expect(got.events.find((x: any) => x.id === past.id)).toMatchObject({ people: 2, fresh: 2, came: 1, missed: 1 });
    expect(got.events.find((x: any) => x.id === next.id)).toMatchObject({ people: 2, fresh: 1 }); // ann had been before
    expect(got.cities.find((x: any) => x.city === `Kochi ${tag}`)).toEqual({ city: `Kochi ${tag}`, people: 1, back: 0, spent: 90_000 });
    expect(got.offers.find((x: any) => x.name === 'FRIENDS').bookings).toBeGreaterThanOrEqual(1);
    expect(got.months[0]).toMatchObject({ month: today.slice(0, 7) });
    expect(got.totals.news).toBeGreaterThanOrEqual(1);
    await get('customers/insights', {}, 403, kit.gate);
  });

  it('stops news for whoever asks, until they tick the box again', async () => {
    const id = await idOf('ann');
    await kit.call('delete', `/store/manage/customers/${id}/news`, { as: kit.gate, status: 403 });
    await kit.call('delete', `/store/manage/customers/${id}/news`, { as: kit.organizer });
    expect((await about('ann')).news).toBe(false);
    await kit.buy(next, who('ann', { news: true }));
    expect((await about('ann')).news).toBe(true);
    await kit.buy(next, who('ann', { news: false })); // their latest answer counts
    expect((await about('ann')).news).toBe(false);
  });
});
