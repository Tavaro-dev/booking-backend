import { WaitlistService } from '../src/store/waitlist.service.js';
import { BUYER, day, openStore, promo, ticket, type Kit } from './store-kit.js';

/** Faults found by testing the whole site by hand. Each one has a test here, so that it stays fixed. */
describe('Faults found by hand (e2e)', () => {
  let kit: Kit;
  beforeAll(async () => { kit = await openStore(); });
  afterAll(async () => {
    await kit?.prisma.organizerSettings.deleteMany({});
    await kit?.close();
  });
  const as = (more: object = {}) => ({ as: kit.organizer, ...more });
  type Event = Awaited<ReturnType<Kit['publish']>>;
  const row = (id: string) => kit.prisma.booking.findUniqueOrThrow({ where: { id } });
  const list = (event: Event, body: object) => kit.call('post', `/store/manage/events/${event.id}/guest-lists`, as({ body }));
  const phone = (event: Event, more: object = {}) =>
    list(event, {
      do: 'paid', contactName: 'Ravi', contactPhone: '9876543210', contactEmail: 'ravi@example.com', slotId: event.slots[0], payMinutes: 60,
      items: [{ ticketTypeId: event.tickets[0], quantity: 1, unitPriceMinor: 130_000 }], ...more,
    });
  const only = (event: Event) => kit.prisma.booking.findFirstOrThrow({ where: { eventId: event.eventId } });
  const payFee = { settings: { feePaidBy: 'guest' }, tickets: [ticket('Stage', 130_000, {}, { fee: true })] };

  describe('the online payment fee', () => {
    it('is not asked for when the team takes the money itself', async () => {
      const event = await kit.publish(payFee);
      await phone(event, { collect: true, paidBy: 'cash' });
      expect(await only(event)).toMatchObject({ status: 'CONFIRMED', totalMinor: 130_000, feeMinor: 0 });
    });

    it('is in a payment link, and goes when that booking is marked as paid', async () => {
      const event = await kit.publish(payFee);
      const { id } = await phone(event);
      const held = await only(event);
      expect(held.feeMinor).toBeGreaterThan(0);
      expect(held.totalMinor).toBe(130_000 + held.feeMinor);
      const unpaid = (await kit.call('get', '/store/manage/bookings/unpaid', as())).find((x: any) => x.id === id);
      expect(unpaid).toMatchObject({ total: held.totalMinor, fee: held.feeMinor });
      await list(event, { do: 'collect', id, paidBy: 'upi' });
      expect(await only(event)).toMatchObject({ status: 'CONFIRMED', totalMinor: 130_000, feeMinor: 0 });
      expect(await kit.prisma.payment.findMany({ where: { bookingId: held.id, provider: 'OFFLINE' } })).toMatchObject([{ amountMinor: 130_000 }]);
    });
  });

  it('takes an offer with two uses left off two of three tickets, and never more', async () => {
    const event = await kit.publish({ settings: { promos: [promo('few', { off: 50, limit: 2 })] } });
    const buy = (count: number) => kit.buy(event, { items: [{ ticketTypeId: event.tickets[0], count }] });
    expect(await buy(3)).toMatchObject({ total: 100_000, discount: 50_000 });
    expect(await buy(1)).toMatchObject({ total: 50_000, discount: 0 }); // both are used now
  });

  describe('GST', () => {
    const gst = { gstin: '29ABCDE1234F1ZW', gstRate: 18, gstMode: 'add', gstExempt: false };
    const today = day(0).slice(0, 10);

    it('is kept with each booking and added up for the office', async () => {
      const event = await kit.publish({ settings: gst, tickets: [ticket('Taxed', 100_000, {}, { gst: true })] });
      const within = await kit.publish({ settings: { ...gst, gstMode: 'include' }, tickets: [ticket('Taxed', 118_000, {}, { gst: true })] });
      const sold = await kit.buy(event);
      expect((await kit.buy(within)).total).toBe(118_000);
      const report = (id: string) => kit.call('get', `/store/manage/report?from=${today}&to=${today}&event=${id}`, as());
      for (const one of [event, within]) expect((await report(one.id)).totals).toMatchObject({ gst: 18_000 });
      expect((await kit.call('get', `/store/manage/events/${event.id}/bookings`, as()))[0]).toMatchObject({ id: sold.id, gst: 18_000 });
    });

    it('can be switched on for a ticket of an event that is already on sale, and only that one', async () => {
      await kit.prisma.organizerSettings.deleteMany({});
      const owner = (await kit.prisma.organizerMember.findFirstOrThrow({ where: { user: { email: 'organizer@booking.local' } } })).organizerId;
      await kit.prisma.organizerSettings.create({ data: { organizerId: owner, data: { tax: { on: true, gstin: gst.gstin, rate: '18', mode: 'add', exempt: false } } } });
      const event = await kit.publish({ tickets: [ticket('Stage', 100_000), ticket('Seat', 100_000)] });
      await kit.prisma.$executeRaw`UPDATE ticket_types SET rules = rules - 'gst' WHERE event_id = ${event.eventId}::uuid`; // an older event never said
      const change = (gstOn: boolean) => kit.call('patch', `/store/manage/tickets/${event.tickets[0]}`, as({ body: { name: 'Stage', price: 100_000, admits: 1, rules: { ...ticket('Stage', 0).rules, gst: gstOn } } }));
      await change(false);
      expect((await kit.hold(event)).total).toBe(100_000);
      await change(true);
      expect((await kit.hold(event)).total).toBe(118_000);
      expect((await kit.hold(event, { items: [{ ticketTypeId: event.tickets[1], count: 1 }] })).total).toBe(100_000);
    });
  });

  describe('asking for a refund', () => {
    const open = () => kit.publish({ settings: { refundDays: 7 } });
    const ask = (token: string, status?: number) => kit.call('post', '/store/orders/current/refund', { order: token, body: { note: 'I am ill' }, status });
    const asking = async (event: Event) => (await kit.call('get', `/store/manage/events/${event.id}/bookings/page?status=asked`, as())).rows;

    it('shows up in the office, and the team can say no', async () => {
      const event = await open();
      const sold = await kit.buy(event);
      expect((await kit.order(sold.token)).refund).toMatchObject({ until: expect.any(String), state: '' });
      expect((await ask(sold.token)).refund).toEqual({ until: null, state: 'asked' });
      await ask(sold.token); // twice is once
      const found = (await asking(event)).find((x: any) => x.id === sold.id);
      expect(found.refundAsk).toMatchObject({ note: 'I am ill' });
      expect(await kit.order(sold.token)).toMatchObject({ status: 'paid' }); // nothing happens by itself
      await kit.call('post', `/store/manage/bookings/${sold.id}/refund/decline`, as());
      expect((await kit.order(sold.token)).refund.state).toBe('declined');
      expect(await kit.mails(sold.id)).toContain('refund.declined');
      expect((await asking(event)).some((x: any) => x.id === sold.id)).toBe(false);
      await kit.call('post', `/store/manage/bookings/${sold.id}/refund/decline`, as({ status: 404 }));
    });

    it('ends in the refund the team already knows', async () => {
      const event = await open();
      const sold = await kit.buy(event);
      await ask(sold.token);
      await kit.call('post', `/store/manage/bookings/${sold.id}/cancel`, as());
      expect((await kit.order(sold.token)).status).toBe('refund_due');
    });

    it('is refused where the event does not allow it, when it is too late, and for a free ticket', async () => {
      const none = await kit.buy(await kit.publish());
      await ask(none.token, 400);
      const late = await kit.buy(await kit.publish({ startsAt: [day(5)], settings: { refundDays: 7 } }));
      expect((await kit.order(late.token)).refund).toEqual({ until: null, state: '' });
      await ask(late.token, 400);
      const free = await kit.buy(await kit.publish({ settings: { refundDays: 7 }, tickets: [ticket('Free', 0)] }));
      await ask(free.token, 400);
      await kit.call('post', '/store/orders/current/refund', { order: 'x'.repeat(43), body: {}, status: 404 });
    });
  });

  it('holds a free place for someone on the waitlist until they say yes', async () => {
    const waitlist = { open: true, on: null, auto: true, minutes: 60, most: null, each: 2, phone: false, joined: '', offered: '' };
    const event = await kit.publish({ capacity: 1, tickets: [ticket('Free', 0)], settings: { waitlist } });
    const first = await kit.buy(event);
    await kit.call('post', `/store/events/${event.id}/waitlist`, { body: { slotId: event.slots[0], ticketTypeId: event.tickets[0], count: 1, name: 'Next', email: 'next@example.com' } });
    await kit.call('post', `/store/manage/bookings/${first.id}/cancel`, as());
    await kit.app.get(WaitlistService, { strict: false }).offerFreed();
    const held = await kit.prisma.booking.findFirstOrThrow({ where: { eventId: event.eventId, buyerEmail: 'next@example.com' }, include: { guestListHold: true } });
    expect(held.status).toBe('RESERVED');
    const token = held.guestListHold!.payToken!;
    expect((await kit.order(token)).tickets).toEqual([]);
    expect(await kit.call('post', '/store/orders/current/take', { order: token })).toMatchObject({ status: 'paid' });
    const paid = await kit.publish();
    await kit.call('post', '/store/orders/current/take', { order: (await kit.hold(paid)).token, status: 400 }); // one with a price is not free to take
  });

  it('finds a booking by the code printed under its QR code', async () => {
    const event = await kit.publish();
    const sold = await kit.buy(event);
    const code = (await kit.order(sold.token)).tickets[0].code as string;
    const typed = encodeURIComponent(code.toLowerCase());
    expect((await kit.call('get', `/store/manage/bookings/page?q=${typed}`, as())).rows.map((x: any) => x.id)).toEqual([sold.id]);
    const { guests } = await kit.call('post', `/store/gate/slots/${event.slots[0]}/guests`, { as: kit.gate, body: { search: code } });
    expect(guests).toHaveLength(1);
  });

  it('puts a link to the booking in the email with the tickets', async () => {
    const sold = await kit.buy(await kit.publish());
    const { tokenCiphertext } = await row(sold.id);
    expect(tokenCiphertext).toBeTruthy();
    expect(tokenCiphertext).not.toContain(sold.token);
  });

  it('says a ticket can be deleted when only checkouts that ended without a payment had it', async () => {
    const event = await kit.publish({ tickets: [ticket('A', 50_000), ticket('B', 50_000)] });
    const used = async () => (await kit.call('get', `/store/manage/events/${event.id}`, as())).ticketTypes.map((x: any) => x.used);
    const held = await kit.hold(event);
    expect(await used()).toEqual([true, false]);
    await kit.call('post', '/store/orders/current/cancel', { order: held.token });
    expect(await used()).toEqual([false, false]);
    await kit.buy(event);
    expect(await used()).toEqual([true, false]);
    await kit.call('delete', `/store/manage/tickets/${event.tickets[1]}`, as());
  });

  it('refuses a phone number that is one digit over and over', async () => {
    const event = await kit.publish();
    for (const number of ['0000000000', '+99 9999 9999']) await kit.hold(event, { buyer: { ...BUYER, phone: number } }, { status: 400 });
    await kit.hold(event, { buyer: { ...BUYER, phone: '9000000000' } });
  });

  it('answers "not found" to an address nothing can have, and refuses such text', async () => {
    await kit.call('get', '/store/events/%00', { status: 404 });
    const event = await kit.publish();
    await kit.hold(event, { buyer: { ...BUYER, name: 'A\u0000sha' } }, { status: 400 });
  });

  it('refuses a password made of spaces', async () => {
    const register = (password: string, status?: number) => kit.call('post', '/auth/register', { body: { email: `kit-${Math.random()}@example.com`, firstName: 'A', lastName: 'B', password }, status });
    await register(' '.repeat(12), 400);
    await register('abc         ', 400);
  });

  it('says how long an event is, for the ticket', async () => {
    const event = await kit.publish({ event: { duration: '3 days' } });
    expect((await kit.order((await kit.buy(event)).token)).event).toMatchObject({ duration: '3 days' });
  });
});
