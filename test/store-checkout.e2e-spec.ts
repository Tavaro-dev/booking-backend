import request from 'supertest';
import { day, openStore, promo, ticket, utc, type Kit } from './store-kit.js';

describe('Guest checkout (e2e)', () => {
  let kit: Kit;
  beforeAll(async () => { kit = await openStore(); });
  afterAll(() => kit?.close());

  it('sells an event with dates only here, not through the older bookings API', async () => {
    const event = await kit.publish({ capacity: 1, tickets: [ticket('Secret', 50_000, {}, { hidden: true })] });
    const res = await request(kit.app.getHttpServer()).post('/api/v1/bookings')
      .set('Authorization', `Bearer ${await kit.signIn('customer@booking.local')}`).set('Idempotency-Key', `old-door-${event.id}`)
      .send({ eventId: event.eventId, items: [{ ticketTypeId: event.tickets[0], quantity: 5 }] });
    expect([res.status, res.body.error.message]).toEqual([400, 'Please book this event on the Tavaro website']);
    expect(await kit.prisma.booking.count({ where: { eventId: event.eventId } })).toBe(0);
  });

  describe('finding an event', () => {
    it('lists a public event with its dates, places left and tickets', async () => {
      const event = await kit.publish({ capacity: 5, startsAt: [day(20), day(21)], tickets: [ticket('General', 50_000), ticket('Secret', 100, {}, { hidden: true })] });
      const listed = (await kit.call('get', '/store/events')).find((x: any) => x.id === event.id);
      expect(listed.slots.map((x: any) => [x.startsAt, x.left])).toEqual([[utc(day(20)), 5], [utc(day(21)), 5]]);
      expect(listed.ticketTypes.map((x: any) => x.name)).toEqual(['General']);
      expect((await kit.call('get', `/store/events/${event.id}`)).title).toBe(event.payload.event.title);
      await kit.call('get', '/store/events/no-such-event', { status: 404 });
    });

    it('keeps link-only and not-yet-live events off every public list', async () => {
      const link = await kit.publish({ settings: { access: 'link' } });
      const locked = await kit.publish({ settings: { access: 'password', password: 'lotus' } });
      const later = await kit.publish({ liveAt: day(2) });
      const open = await kit.publish();
      const hidden = [link.id, locked.id, later.id];
      const lists = [
        (await kit.call('get', '/store/events')).map((x: any) => x.id),
        (await kit.call('get', '/store/landing')).map((x: any) => x.id),
        (await kit.call('get', '/events?limit=100')).items.map((x: any) => x.slug),
      ];
      for (const ids of lists) {
        expect(ids).toContain(open.id);
        expect(ids.filter((id: string) => hidden.includes(id))).toEqual([]);
      }
      for (const id of hidden) await kit.call('get', `/events/${id}`, { status: 404 });
      expect((await kit.call('get', `/store/events/${link.id}`)).id).toBe(link.id); // its own link still works
      await kit.call('get', `/store/events/${later.id}`, { status: 404 });
      await kit.hold(later, {}, { status: 400 });
    });

    it('opens a password event only with the password', async () => {
      const event = await kit.publish({ settings: { access: 'password', password: 'lotus' } });
      const shut = await kit.call('get', `/store/events/${event.id}`);
      expect([shut.locked, shut.slots, shut.ticketTypes]).toEqual([true, [], []]);
      await kit.call('post', `/store/events/${event.id}/password`, { body: { password: 'rose' }, status: 400 });
      const { pass } = await kit.call('post', `/store/events/${event.id}/password`, { body: { password: 'lotus' } });
      expect((await kit.call('get', `/store/events/${event.id}`, { pass })).slots).toHaveLength(1);
      await kit.hold(event, {}, { status: 400 });
      expect((await kit.hold(event, {}, { pass })).total).toBe(50_000);
    });

    it('tells the landing page the dates, prices, and when every date to come is full', async () => {
      const event = await kit.publish({ capacity: 1, startsAt: [day(10), day(11)] });
      const mine = async () => (await kit.call('get', '/store/landing')).find((x: any) => x.id === event.id);
      expect(await mine()).toMatchObject({ slots: [utc(day(10)), utc(day(11))], soldOut: false, ticketTypes: [{ name: 'General', price: 50_000 }], imageSrc: expect.stringMatching(/^\/photos\//) });
      await kit.buy(event);
      expect((await mine()).soldOut).toBe(false);
      await kit.buy(event, { slotId: event.slots[1] });
      expect((await mine()).soldOut).toBe(true);
    });

    it('says whether payments are open', async () => {
      expect(await kit.call('get', '/store/status')).toEqual({ paymentsOpen: true, provider: 'test' });
    });
  });

  describe('booking', () => {
    it('holds, takes payment, and gives one ticket for each place', async () => {
      const event = await kit.publish({ settings: { link: 'https://join.example', done: 'See you there' } });
      const held = await kit.hold(event, { items: [{ ticketTypeId: event.tickets[0], count: 2 }] });
      const waiting = await kit.order(held.token);
      expect(waiting).toMatchObject({ status: 'pending', total: 100_000, tickets: [], after: { link: '', done: '' } });
      expect(waiting.checkout.orderId).toBeTruthy();
      await kit.call('post', '/store/orders/current/verify', { order: held.token, body: { ...kit.signed(waiting.checkout.orderId), razorpay_signature: 'forged' }, status: 400 });
      const done = await kit.call('post', '/store/orders/current/verify', { order: held.token, body: kit.signed(waiting.checkout.orderId) });
      expect(done).toMatchObject({ status: 'paid', after: { link: 'https://join.example', done: 'See you there' } });
      expect(new Set(done.tickets.map((x: any) => x.code)).size).toBe(2);
      expect(await kit.mails(done.id)).toEqual(expect.arrayContaining(['tickets.delivered', 'payment.captured']));
      expect((await kit.call('get', `/store/events/${event.id}`)).slots[0].left).toBe(48);
      await kit.call('get', '/store/orders/current', { order: 'someone-elses', status: 404 });
    });

    it('confirms from the webhook alone, once, and ignores a wrong amount or an unsigned one', async () => {
      const event = await kit.publish();
      const held = await kit.hold(event);
      const { checkout } = await kit.order(held.token);
      await kit.paid(checkout.orderId, 1);
      expect((await kit.order(held.token)).status).toBe('pending');
      await kit.webhook('payment.authorized', { id: `pay_ok_${checkout.orderId}`, order_id: checkout.orderId, amount: 50_000, currency: 'INR' });
      expect((await kit.order(held.token)).status).toBe('pending');
      await kit.paid(checkout.orderId, 50_000);
      await kit.paid(checkout.orderId, 50_000);
      expect(await kit.order(held.token)).toMatchObject({ status: 'paid', tickets: [{ position: 1 }] });
      expect(await kit.prisma.refund.count({ where: { booking: { event: { slug: event.id } } } })).toBe(0);
      await kit.call('post', '/payments/webhooks/razorpay', { body: { event: 'payment.captured' }, status: 400 });
    });

    it('confirms a free booking straight away', async () => {
      const event = await kit.publish({ tickets: [ticket('Free', 0)] });
      expect(await kit.buy(event)).toMatchObject({ status: 'paid', total: 0, tickets: [{ name: 'Free' }] });
    });

    it('gives the places back when the guest changes their mind or the time runs out', async () => {
      const event = await kit.publish({ capacity: 1 });
      const first = await kit.hold(event);
      await kit.hold(event, {}, { status: 409 });
      expect((await kit.call('post', '/store/orders/current/cancel', { order: first.token })).status).toBe('cancelled');
      const second = await kit.hold(event);
      await kit.prisma.booking.updateMany({ where: { code: second.code }, data: { expiresAt: new Date(Date.now() - 1000) } });
      expect((await kit.order(second.token)).status).toBe('expired');
      expect((await kit.buy(event)).status).toBe('paid');
      const paid = await kit.buy(await kit.publish());
      expect((await kit.call('post', '/store/orders/current/cancel', { order: paid.token })).status).toBe('paid');
    });

    it('never sells one place twice, however many ask at once', async () => {
      const event = await kit.publish({ capacity: 3 });
      const asks = await Promise.allSettled(Array.from({ length: 5 }, () => kit.hold(event)));
      expect(asks.filter((x) => x.status === 'fulfilled')).toHaveLength(3);
    });

    it('stops one address from holding everything', async () => {
      const event = await kit.publish();
      const { MAX_HOLDS_PER_IP: most } = await import('../src/store/codes.js');
      const held = await kit.hold(event);
      const { holdIp } = await kit.prisma.booking.findFirstOrThrow({ where: { code: held.code } });
      expect(holdIp).toBeNull(); // the kit clears it
      const row = await kit.prisma.booking.findFirstOrThrow({ where: { code: held.code } });
      await kit.prisma.booking.createMany({
        data: ['127.0.0.1', '::ffff:127.0.0.1', '::1'].flatMap((ip) => Array.from({ length: most }, (_, i) => ({
          eventId: row.eventId, slotId: row.slotId, status: 'RESERVED' as const, currency: 'INR', subtotalMinor: 0, totalMinor: 0,
          idempotencyKey: `kit:${ip}:${i}:${row.id}`, holdIp: ip, expiresAt: new Date(Date.now() + 60_000),
        }))),
      });
      const refused = await kit.hold(event, {}, { status: 409 });
      expect(refused.message).toMatch(/Too many unpaid/);
    });

    it('checks what was typed', async () => {
      const event = await kit.publish();
      const { BUYER } = await import('./store-kit.js');
      for (const bad of [
        { items: [] }, { items: [{ ticketTypeId: event.tickets[0], count: 11 }] }, { buyer: { ...BUYER, email: 'nope' } },
        { buyer: { ...BUYER, postal: '12' } }, { slotId: 'x' },
      ]) await kit.hold(event, bad, { status: 400 });
    });
  });

  describe('ticket rules', () => {
    it('keeps to each ticket\'s number, minimum, maximum and time on sale', async () => {
      const event = await kit.publish({ tickets: [
        ticket('Few', 100, { quantity: 1 }), ticket('Pairs', 100, {}, { min: 2, max: 4 }), ticket('Later', 100, {}, { from: day(5) }), ticket('Over', 100, {}, { to: day(-1) }),
      ] });
      const [few, pairs, later, over] = event.tickets;
      const items = (ticketTypeId: string, count: number) => ({ items: [{ ticketTypeId, count }] });
      await kit.hold(event, items(few, 1));
      await kit.hold(event, items(few, 1), { status: 409 });
      await kit.hold(event, items(pairs, 1), { status: 400 });
      await kit.hold(event, items(pairs, 5), { status: 400 });
      await kit.hold(event, items(pairs, 2));
      await kit.hold(event, items(later, 1), { status: 400 });
      await kit.hold(event, items(over, 1), { status: 400 });
    });

    it('counts everyone a table ticket admits, and the places in a section', async () => {
      const event = await kit.publish({ capacity: 6, tickets: [ticket('Table', 400, { admits: 4 }), ticket('Lawn', 100, {}, { section: 'Lawn', places: 1 })] });
      const [table, lawn] = event.tickets;
      await kit.hold(event, { items: [{ ticketTypeId: table, count: 1 }] });
      await kit.hold(event, { items: [{ ticketTypeId: table, count: 1 }] }, { status: 409 });
      await kit.hold(event, { items: [{ ticketTypeId: lawn, count: 1 }] });
      await kit.hold(event, { items: [{ ticketTypeId: lawn, count: 1 }] }, { status: 409 });
    });

    it('lets a guest pay more for a donation ticket, never less', async () => {
      const event = await kit.publish({ tickets: [ticket('Give', 10_000, {}, { donation: true })] });
      const give = (amount: number) => kit.hold(event, { items: [{ ticketTypeId: event.tickets[0], count: 1, amount }] });
      expect((await give(25_000)).total).toBe(25_000);
      expect((await give(500)).total).toBe(10_000);
    });

    it('adds GST and the payment fee as the event is set', async () => {
      const price = 100_000;
      const total = async (settings: object, rules: object) => (await kit.hold(await kit.publish({ settings, tickets: [ticket('G', price, {}, rules)] }))).total;
      expect(await total({ gstRate: 18, gstMode: 'add' }, { gst: true })).toBe(118_000);
      expect(await total({ gstRate: 18, gstMode: 'include' }, { gst: true })).toBe(price);
      expect(await total({}, { fee: true })).toBe(price + Math.round(price * 0.02 * 1.18));
    });
  });

  describe('discounts', () => {
    it('shows and charges the same price as a limited discount runs down', async () => {
      const event = await kit.publish({ settings: { promos: [promo('early', { limit: 3 })] } });
      const shown = async () => (await kit.call('get', `/store/events/${event.id}`)).settings.promos.map((x: any) => x.limit);
      const items = (count: number) => ({ items: [{ ticketTypeId: event.tickets[0], count }] });
      expect(await shown()).toEqual([3]);
      expect((await kit.hold(event, items(2))).total).toBe(50_000);
      expect(await shown()).toEqual([1]); // so the page knows only one more can have it
      expect((await kit.hold(event, items(2))).total).toBe(75_000); // one with it, one without
      expect(await shown()).toEqual([]);
      expect((await kit.hold(event)).total).toBe(50_000);
    });

    it('takes a code, shows what it reveals, and refuses it once used up', async () => {
      const event = await kit.publish({
        settings: { promos: [promo('c', { kind: 'code', name: 'VIP', unit: 'amount', off: 10_000, limit: 1, reveal: true })] },
        tickets: [ticket('General', 50_000), ticket('Backstage', 90_000, {}, { hidden: true })],
      });
      const page = await kit.call('get', `/store/events/${event.id}`);
      expect([page.codes, page.settings.promos]).toEqual([true, []]);
      const use = (code: string) => kit.call('post', `/store/events/${event.id}/code`, { body: { code } });
      expect((await use('wrong'))?.promo).toBeUndefined();
      const found = await use('vip');
      expect([found.promo.limit, found.ticketTypes.map((x: any) => x.name)]).toEqual([1, ['Backstage']]);
      const backstage = { items: [{ ticketTypeId: event.tickets[1], count: 1 }] };
      await kit.hold(event, backstage, { status: 400 });
      expect((await kit.hold(event, { ...backstage, code: 'VIP' })).total).toBe(80_000);
      await kit.hold(event, { code: 'VIP' }, { status: 400 });
      expect((await use('VIP'))?.promo).toBeUndefined();
    });

    it('gives group and buy-more-pay-less discounts', async () => {
      const total = async (one: object, count: number) => {
        const event = await kit.publish({ settings: { promos: [promo('p', one)] } });
        return (await kit.hold(event, { items: [{ ticketTypeId: event.tickets[0], count }] })).total;
      };
      expect(await total({ kind: 'quantity', off: 20, minTickets: 3 }, 2)).toBe(100_000);
      expect(await total({ kind: 'quantity', off: 20, minTickets: 3 }, 3)).toBe(140_000);
      expect(await total({ kind: 'bxgy', get: 4, pay: 3 }, 4)).toBe(150_000);
    });
  });

  describe('add-ons, donations and questions', () => {
    const addon = { id: 'dinner', name: 'Dinner', description: '', note: 'At 8 pm', price: 20_000, quantity: 2, min: 1, max: 2, needs: '', from: '', to: '' };
    const ask = (id: string, more: object = {}) => ({ id, text: `${id}?`, kind: 'short', choices: [], required: true, when: 'before', to: null, ...more });

    it('sells add-ons while they last and takes a donation', async () => {
      const event = await kit.publish({ settings: { addons: [addon], donations: [{ id: 'trees', name: 'Trees', description: '', amount: 5000, fixed: false, from: '', to: '' }] } });
      const order = await kit.buy(event, { extras: [{ id: 'dinner', count: 2 }, { id: 'trees', count: 1, amount: 7000 }] });
      expect(order.total).toBe(50_000 + 40_000 + 7000);
      expect(order.after.notes).toEqual([{ name: 'Dinner', note: 'At 8 pm' }]);
      await kit.hold(event, { extras: [{ id: 'dinner', count: 1 }] }, { status: 409 });
      await kit.hold(event, { extras: [{ id: 'dinner', count: 3 }] }, { status: 400 });
      await kit.hold(event, { extras: [{ id: 'gone', count: 1 }] }, { status: 400 });
    });

    it('asks before and after booking, and checks the answers', async () => {
      const event = await kit.publish({ settings: { questions: [ask('meal', { kind: 'one', choices: ['Veg', 'Fish'] }), ask('tee', { when: 'after' })] } });
      await kit.hold(event, {}, { status: 400 });
      await kit.hold(event, { answers: [{ id: 'meal', n: 0, value: 'Soup' }] }, { status: 400 });
      const order = await kit.buy(event, { answers: [{ id: 'meal', n: 0, value: 'Veg' }] });
      expect([order.answers.map((x: any) => x.value), order.after.canAnswer]).toEqual([['Veg'], true]);
      const reply = (value: string, status = 200) => kit.call('post', '/store/orders/current/answers', { order: order.token, body: { answers: [{ id: 'tee', n: 0, value }] }, status });
      expect((await reply('Large')).answers.map((x: any) => x.value)).toEqual(['Veg', 'Large']);
      await reply('Small', 400); // this event doesn't let them change it
    });
  });
});
