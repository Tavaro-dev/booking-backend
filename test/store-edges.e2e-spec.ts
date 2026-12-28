import pg from 'pg';
import { BUYER, day, openStore, promo, ticket, type Kit } from './store-kit.js';

/** Every bug found by hand in December 2026, so none of them comes back. */
describe('Store, the edges (e2e)', () => {
  let kit: Kit;
  beforeAll(async () => { kit = await openStore(); });
  afterAll(async () => {
    await kit?.prisma.organizerSettings.deleteMany();
    await kit?.close();
  });
  const as = (more: object = {}) => ({ as: kit.organizer, ...more });
  const manage = (id: string) => kit.call('get', `/store/manage/events/${id}`, as());
  const abandon = async (event: Awaited<ReturnType<Kit['publish']>>) => {
    const held = await kit.hold(event);
    await kit.call('post', '/store/orders/current/cancel', { order: held.token });
    return kit.prisma.booking.findFirstOrThrow({ where: { eventId: event.eventId }, include: { payments: true } });
  };

  it('keeps categories apart when their names have no Latin letters, or differ in capitals', async () => {
    const tag = Math.random().toString(36).slice(2, 7);
    const names = ['संगीत', 'భోజనం', `QA Yoga ${tag}`];
    const made = [];
    for (const category of names) made.push(await kit.publish({ event: { category } }));
    const other = await kit.publish({ event: { category: `qa yoga ${tag}` } });
    const again = await kit.publish({ event: { category: 'भोजन' } });
    const same = await kit.publish({ event: { category: 'संगीत' } });
    expect(await Promise.all(made.map(async (event) => (await manage(event.id)).category))).toEqual(names);
    expect((await manage(other.id)).category).toBe(`QA Yoga ${tag}`);
    expect((await manage(again.id)).category).toBe('भोजन');
    const ids = await kit.prisma.event.findMany({ where: { slug: { in: [made[0].id, same.id] } }, select: { categoryId: true } });
    expect(ids[0].categoryId).toBe(ids[1].categoryId);
  });

  it('lets in the rest of a guest-list party when one of them is in already', async () => {
    const event = await kit.publish({ lists: [{ name: 'Press', most: null, guests: [{ name: 'Mira', email: '', plus: 3 }] }] });
    const { id } = await kit.prisma.listGuest.findFirstOrThrow({ where: { list: { eventId: event.eventId } } });
    const arrive = (...places: number[]) => kit.call('put', `/store/gate/slots/${event.slots[0]}/arrivals`, { as: kit.gate, body: { tickets: places.map((n) => `list:${id}:${n}`), arrived: true } });
    await arrive(1);
    await arrive(1, 2);
    await Promise.all([arrive(1, 2, 3, 4), arrive(1, 2, 3, 4)]); // two phones at once
    expect(await kit.prisma.listEntry.count({ where: { guestId: id } })).toBe(4);
    await kit.prisma.listEntry.deleteMany({ where: { guestId: id } });
  });

  it('keeps the only ticket of an event on sale, even with two deletes at once', async () => {
    const event = await kit.publish({ tickets: [ticket('A', 100), ticket('B', 100)] });
    const gone = await Promise.allSettled(event.tickets.map((id) => kit.call('delete', `/store/manage/tickets/${id}`, as())));
    expect(gone.map((x) => x.status).sort()).toEqual(['fulfilled', 'rejected']);
    const [left] = (await manage(event.id)).ticketTypes;
    expect((await kit.call('delete', `/store/manage/tickets/${left.id}`, as({ status: 400 }))).message).toMatch(/at least one ticket/);
    await kit.call('post', `/store/manage/events/${event.id}/unpublish`, as());
    await kit.call('delete', `/store/manage/tickets/${left.id}`, as());
  });

  it('publishes and changes an event with 100 dates', async () => {
    // The database can be far away, so what counts is how often it is asked: once for each date took longer than a save may.
    const asked = vi.spyOn(pg.Client.prototype, 'query');
    const event = await kit.publish({ startsAt: Array.from({ length: 100 }, (_, i) => day(i + 2)) });
    expect(event.slots).toHaveLength(100);
    await kit.send({ ...event.payload, id: event.id, capacity: 60, startsAt: Array.from({ length: 100 }, (_, i) => day(i + 3)) }, 201, null);
    expect(asked.mock.calls.length).toBeGreaterThan(10);
    expect(asked.mock.calls.length).toBeLessThan(120);
    asked.mockRestore();
    const slots = await kit.prisma.eventSlot.findMany({ where: { eventId: event.eventId } });
    expect([slots.length, new Set(slots.map((x) => x.capacity)).size, slots[0].capacity]).toEqual([100, 1, 60]);
  });

  it('gives the last page when asked for one far past it', async () => {
    const event = await kit.publish({ tickets: [ticket('Free', 0)] });
    for (let i = 0; i < 3; i++) await kit.buy(event);
    const page = (more: string) => kit.call('get', `/store/manage/events/${event.id}/bookings/page?per=2&${more}`, as());
    expect(await page('page=999999')).toMatchObject({ page: 1, total: 3, rows: [{}] });
    expect(await page('page=999999&q=nobody')).toMatchObject({ page: 0, total: 0, rows: [] });
  }, 10_000);

  describe('a booking that was given up', () => {
    it('no longer keeps its date or ticket, and money that still comes is sent back', async () => {
      const event = await kit.publish({ startsAt: [day(5), day(6)], tickets: [ticket('A', 50_000), ticket('B', 100)] });
      const { payments: [payment], id } = await abandon(event);
      await kit.call('delete', `/store/manage/slots/${event.slots[0]}`, as());
      await kit.call('delete', `/store/manage/tickets/${event.tickets[0]}`, as());
      const mine = await manage(event.id);
      expect([mine.slots.length, mine.ticketTypes.length]).toEqual([1, 1]);
      await kit.paid(payment.providerOrderId, payment.amountMinor);
      expect(await kit.prisma.refund.findFirstOrThrow({ where: { bookingId: id } })).toMatchObject({ amountMinor: payment.amountMinor });
      expect(await kit.prisma.ticket.count({ where: { bookingId: id } })).toBe(0);
    });

    it('also lets go in the event builder', async () => {
      const event = await kit.publish({ startsAt: [day(5), day(6)], tickets: [ticket('A', 100), ticket('B', 100)] });
      await abandon(event);
      await kit.send({ ...event.payload, id: event.id, startsAt: [day(6)], tickets: [ticket('B', 100, { id: event.tickets[1] })] }, 201, null);
    });

    it('is not one that is being paid for, was paid, or was paid and cancelled', async () => {
      const event = await kit.publish({ startsAt: [day(5), day(6)], tickets: [ticket('A', 50_000), ticket('B', 100)] });
      const stays = async () => {
        await kit.call('delete', `/store/manage/slots/${event.slots[0]}`, as({ status: 409 }));
        await kit.call('delete', `/store/manage/tickets/${event.tickets[0]}`, as({ status: 409 }));
      };
      const held = await kit.hold(event);
      await stays();
      await kit.call('post', '/store/orders/current/pay-test', { order: held.token });
      await stays();
      const { id } = await kit.prisma.booking.findFirstOrThrow({ where: { eventId: event.eventId } });
      await kit.call('post', `/store/manage/bookings/${id}/cancel`, as());
      await stays();
    });
  });

  it('never sets a ticket below what is sold', async () => {
    const event = await kit.publish({ tickets: [ticket('A', 0)] });
    await kit.buy(event, { items: [{ ticketTypeId: event.tickets[0], count: 3 }] });
    const change = (quantity: number, status: number) => kit.call('patch', `/store/manage/tickets/${event.tickets[0]}`, as({ body: { name: 'A', price: 0, admits: 1, quantity }, status }));
    expect((await change(2, 409)).message).toMatch(/3 of A are already sold/);
    await change(3, 200);
    const edit = (quantity: number, status: number) => kit.send({ ...event.payload, id: event.id, tickets: [ticket('A', 0, { id: event.tickets[0], quantity })] }, status, null);
    await edit(2, 409);
    await edit(3, 201);
  });

  describe('checks what is sent past the forms', () => {
    it('buyers', async () => {
      const event = await kit.publish({ tickets: [ticket('A', 0)] });
      for (const wrong of [{ name: '  ' }, { address: ' ' }, { city: ' ' }, { state: ' ' }, { phone: '' }, { phone: 'abc' }, { phone: '123' }, { phone: '-------' }]) await kit.hold(event, { buyer: { ...BUYER, ...wrong } }, { status: 400 });
      await kit.hold(event, { buyer: { ...BUYER, name: ' Asha ', phone: ' +91 (98765) 43-210 ' } });
    });

    it('answers', async () => {
      const question = (id: string, kind: string) => ({ id, text: id, kind, choices: [], required: true, when: 'before', to: null });
      const event = await kit.publish({ tickets: [ticket('A', 0)], settings: { questions: [question('name', 'short'), question('born', 'date')] } });
      const answer = (name: string, born: string, status?: number) => kit.hold(event, { answers: [{ id: 'name', n: 0, value: name }, { id: 'born', n: 0, value: born }] }, { status });
      await answer('   ', '2020-01-31', 400);
      await answer('Asha', '2026-13-45', 400);
      await answer('Asha', '2026-02-31', 400);
      await answer(' Asha ', '2024-02-29');
    });

    it('tickets', async () => {
      const event = await kit.publish({ tickets: [ticket('VIP', 100), ticket('GA', 100)] });
      const add = (body: object, status: number) => kit.call('post', `/store/manage/events/${event.id}/tickets`, as({ body: { name: 'New', price: 100, admits: 1, ...body }, status }));
      await add({ name: '   ' }, 400);
      await add({ name: 'vip' }, 409);
      await add({ rules: { min: 5, max: 2 } }, 400);
      await add({ price: 1_000_000_000 }, 400);
      await add({ quantity: 3_000_000_000 }, 400);
      await kit.call('patch', `/store/manage/tickets/${event.tickets[1]}`, as({ body: { name: 'Vip', price: 100, admits: 1 }, status: 409 }));
      await kit.call('patch', `/store/manage/tickets/${event.tickets[0]}`, as({ body: { name: 'Vip', price: 100, admits: 1 } })); // its own name may change
      const built = (...tickets: object[]) => kit.send(kit.built({ tickets }), 400);
      await built(ticket('VIP', 100), ticket('vip', 100));
      await built(ticket('A', 100, {}, { min: 5, max: 2 }));
      await built(ticket('A', 300_000_000_00));
      await built(ticket('A', 100, { quantity: 3_000_000_000 }));
    });

    it('amounts too large for one payment', async () => {
      const event = await kit.publish({ tickets: [ticket('Gold', 999_999_999)], settings: { promos: [promo('all', { off: 100 })] } });
      expect((await kit.hold(event, { items: [{ ticketTypeId: event.tickets[0], count: 3 }] }, { status: 400 })).message).toMatch(/fewer tickets/);
      const call = (unitPriceMinor: number, quantity: number) => kit.call('post', `/store/manage/events/${event.id}/guest-lists`, as({ status: 400, body: { do: 'paid', id: '', contactName: 'Asha', contactPhone: '9876543210', contactEmail: 'a@example.com', slotId: event.slots[0], items: [{ ticketTypeId: event.tickets[0], quantity, unitPriceMinor }], payMinutes: 60, collect: true } }));
      expect((await call(3_000_000_000, 1)).message).toMatch(/at most/);
      expect((await call(999_999_999, 3)).message).toMatch(/fewer tickets/);
    });

    it('dates', async () => {
      const event = await kit.publish();
      const year = new Date().getFullYear() + 1;
      for (const startsAt of [`${year}-02-31T18:00`, `${year}-13-01T18:00`, 'soon']) {
        await kit.call('post', `/store/manage/events/${event.id}/slots`, as({ body: { startsAt, capacity: 5 }, status: 400 }));
        await kit.send(kit.built({ startsAt: [startsAt] }), 400);
      }
      expect((await kit.send(kit.built({ startsAt: [day(5)], liveAt: day(6) }), 400)).message).toMatch(/before the event starts/);
      await kit.publish({ startsAt: [day(5), day(8)], liveAt: day(6) });
    });

    it('GST', async () => {
      const change = async (tax: object, status = 200) => {
        const got = await kit.call('patch', '/store/manage/settings', { as: kit.admin, status, body: { payload: JSON.stringify({ tax }) } });
        return got.data?.tax ?? got.tax ?? got;
      };
      const good = { on: true, gstin: '29ABCDE1234F1ZW', name: 'Lake Events', rate: '18', mode: 'add', exempt: false };
      await change({ ...good, gstin: '29ABCDE1234F1Z5' }, 400);
      await change({ ...good, gstin: '' }, 400);
      for (const rate of ['999', '41', '0', '', 'lots']) await change({ ...good, rate }, 400);
      expect(await change(good)).toEqual(good);
      // Half filled in, and off: every event copies this, so it has to be whole.
      expect(await change({ on: false })).toEqual({ on: false, gstin: '', name: '', rate: '18', mode: 'add', exempt: false });
      await kit.send(kit.built({ settings: { gstin: '29ABCDE1234F1Z5', gstRate: 18 } }), 400);
      await kit.send(kit.built({ settings: { gstin: good.gstin, gstRate: 999 } }), 400);
      await kit.publish({ settings: { gstin: good.gstin, gstRate: 18 } });
    });

    it('staff names and new passwords', async () => {
      const email = `kit-${Date.now()}@example.com`;
      const add = (name: string, status: number) => kit.call('post', '/store/staff', { as: kit.admin, status, body: { name, email, role: 'gate' } });
      await add('   ', 400);
      const { password } = await add('Gita', 201);
      kit.people.push(email);
      const token = await kit.signIn(email, password);
      const change = (newPassword: string, status?: number) => kit.call('post', '/auth/change-password', { as: token, status, body: { currentPassword: password, newPassword } });
      expect((await change(password, 400)).message).toMatch(/different/);
      await change(`${password}-new`);
      await kit.signIn(email, `${password}-new`);
    });
  });
});
