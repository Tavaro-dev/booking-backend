import request from 'supertest';
import { day, openStore, PHOTO, promo, ticket, utc, type Kit } from './store-kit.js';

describe('Organizer dashboard (e2e)', () => {
  let kit: Kit;
  beforeAll(async () => { kit = await openStore(); });
  afterAll(() => kit?.close());
  const as = (more: object = {}) => ({ as: kit.organizer, ...more });
  const manage = (id: string) => kit.call('get', `/store/manage/events/${id}`, as());

  it('is for signed-in organizers only', async () => {
    const event = await kit.publish();
    await kit.call('get', '/store/manage/events', { status: 401 });
    await kit.call('get', '/store/manage/events', { as: kit.gate, status: 403 });
    await kit.call('post', `/store/manage/events/${event.id}/cancel`, { as: kit.gate, status: 403 });
    await kit.call('get', '/store/staff', as({ status: 403 }));
    expect(await kit.call('get', '/store/me', as())).toMatchObject({ email: 'organizer@booking.local', role: 'organizer' });
  });

  describe('the event builder', () => {
    it('publishes an event with everything on it', async () => {
      const event = await kit.publish({
        startsAt: [day(12), day(11)], capacity: 40, settings: { pin: true, promos: [promo('early', { limit: 5 })] },
        lists: [{ name: 'Press', most: 5, guests: [{ name: 'Mira', email: '', plus: 1 }] }],
      });
      const mine = await manage(event.id);
      expect(mine).toMatchObject({ status: 'published', venue: 'Lake Hall, Mysuru', settings: { pin: true, promos: [{ limit: 5 }] } });
      expect(mine.slots.map((x: any) => x.startsAt)).toEqual([utc(day(11)), utc(day(12))]);
      expect((await kit.call('get', '/store/manage/events', as())).map((x: any) => x.id)).toContain(event.id);
      expect(await kit.call('get', `/store/manage/events/${event.id}/guest-lists`, as())).toMatchObject([{ name: 'Press', guests: [{ name: 'Mira', plus: 1 }] }]);
    });

    it('puts a new venue in its own city, not always in Hyderabad', async () => {
      const event = await kit.publish();
      const { venue } = await kit.prisma.event.findUniqueOrThrow({ where: { slug: event.id }, include: { venue: true } });
      expect([venue.name, venue.city]).toEqual(['Lake Hall, Mysuru', 'Mysuru']);
    });

    it('says what is missing', async () => {
      await kit.send(kit.built(), 400, null); // no photo
      await kit.send(kit.built(), 400, Buffer.from('not a picture'));
      await kit.send(kit.built({ startsAt: [day(-1)] }), 400);
      await kit.send(kit.built({ tickets: [] }), 400);
      await kit.send(kit.built({ tickets: [ticket('Cheap', 50)] }), 400);
      await kit.send(kit.built({ settings: { access: 'password' } }), 400);
      expect((await kit.send(kit.built({ tickets: [ticket('Same', 100), ticket('Same', 200)] }), 400)).message).toMatch(/same name/);
    });

    it('edits an event, and lets two tickets swap names', async () => {
      const event = await kit.publish({ tickets: [ticket('Front', 90_000), ticket('Back', 40_000)] });
      const [front, back] = event.tickets;
      const again = await kit.send({ ...event.payload, id: event.id, tickets: [ticket('Back', 90_000, { id: front }), ticket('Front', 40_000, { id: back })] }, 201, null);
      expect(again.tickets).toEqual([front, back]);
      expect((await manage(event.id)).ticketTypes.map((x: any) => [x.id, x.name, x.price])).toEqual([[front, 'Back', 90_000], [back, 'Front', 40_000]]);
    });

    it('keeps what people have booked', async () => {
      const event = await kit.publish({ startsAt: [day(5), day(6)], tickets: [ticket('A', 100), ticket('B', 100)] });
      await kit.buy(event);
      const edit = (more: object, status: number) => kit.send({ ...event.payload, id: event.id, tickets: [ticket('A', 100, { id: event.tickets[0] }), ticket('B', 100, { id: event.tickets[1] })], ...more }, status, null);
      await edit({ startsAt: [day(6)] }, 409);
      await edit({ tickets: [ticket('B', 100, { id: event.tickets[1] })] }, 409);
      await edit({ startsAt: [day(5)], tickets: [ticket('A', 200, { id: event.tickets[0] })] }, 201); // the empty date and ticket may go
      const mine = await manage(event.id);
      expect([mine.slots.length, mine.ticketTypes.length]).toEqual([1, 1]);
    });
  });

  describe('a draft, step by step', () => {
    const draft = (more: object = {}) => ({ title: 'Step by step', category: 'Kit', venue: 'Lake Hall', description: 'Short', about: 'Long', imageAlt: 'A hall', ...more });
    const save = async (photo: boolean) => {
      let ask = request(kit.app.getHttpServer()).post('/api/v1/store/manage/events').set('Authorization', `Bearer ${kit.organizer}`);
      for (const [key, value] of Object.entries(draft())) ask = ask.field(key, value as string);
      const res = await (photo ? ask.attach('photo', PHOTO, 'a.png') : ask).expect(201);
      const slug = (res.body.data ?? res.text) as string;
      kit.made.add(slug);
      return slug;
    };

    it('goes on sale once it has a photo, a date and a ticket, and off again', async () => {
      const bare = await save(false);
      expect((await manage(bare)).everLive).toBe(false);
      expect((await kit.call('post', `/store/manage/events/${bare}/publish`, as({ status: 400 }))).message).toMatch(/photo and a date still to come and a ticket/);
      const id = await save(true);
      await kit.call('post', `/store/manage/events/${id}/slots`, as({ body: { startsAt: day(9), capacity: 10 } }));
      await kit.call('post', `/store/manage/events/${id}/tickets`, as({ body: { name: 'GA', price: 100, admits: 1 } }));
      await kit.call('post', `/store/manage/events/${id}/publish`, as());
      expect((await kit.call('get', `/store/events/${id}`)).slots).toHaveLength(1);
      await kit.call('patch', `/store/manage/events/${id}`, as({ body: draft({ title: 'New name' }) }));
      expect((await manage(id)).title).toBe('New name');
      await kit.call('post', `/store/manage/events/${id}/unpublish`, as());
      await kit.call('get', `/store/events/${id}`, { status: 404 });
      // A draft again, but one whose bookings the dashboard still has to show.
      expect(await manage(id)).toMatchObject({ status: 'draft', everLive: true });
      expect((await kit.call('get', '/store/manage/events', as())).find((x: any) => x.id === id).everLive).toBe(true);
    });

    it('goes back on sale after its first date has passed', async () => {
      const event = await kit.publish({ startsAt: [day(3), day(4)] });
      await kit.call('post', `/store/manage/events/${event.id}/unpublish`, as());
      await kit.prisma.eventSlot.update({ where: { id: event.slots[0] }, data: { startsAt: new Date(Date.now() - 86_400_000) } });
      await kit.call('post', `/store/manage/events/${event.id}/publish`, as());
      const { startsAt } = await kit.prisma.event.findUniqueOrThrow({ where: { slug: event.id } });
      expect(startsAt.toISOString()).toBe(utc(day(4)));
    });
  });

  it('adds, resizes and removes dates', async () => {
    const event = await kit.publish({ capacity: 5 });
    const add = (startsAt: string, status = 201) => kit.call('post', `/store/manage/events/${event.id}/slots`, as({ body: { startsAt, capacity: 5 }, status }));
    await add(day(31));
    expect((await add(day(31), 409)).message).toMatch(/already has that date/);
    await add(day(-1), 400);
    await kit.buy(event, { items: [{ ticketTypeId: event.tickets[0], count: 3 }] });
    const slot = event.slots[0];
    await kit.call('patch', `/store/manage/slots/${slot}`, as({ body: { capacity: 2 }, status: 400 }));
    await kit.call('patch', `/store/manage/slots/${slot}`, as({ body: { capacity: 3 } }));
    await kit.call('delete', `/store/manage/slots/${slot}`, as({ status: 409 }));
    const other = (await manage(event.id)).slots.find((x: any) => x.id !== slot).id;
    await kit.call('delete', `/store/manage/slots/${other}`, as());
    expect((await manage(event.id)).slots).toHaveLength(1);
  });

  it('adds, changes and removes tickets, and refuses a name twice', async () => {
    const event = await kit.publish();
    const path = `/store/manage/events/${event.id}/tickets`;
    const body = { name: 'Balcony', price: 200, admits: 1, quantity: 5 };
    await kit.call('post', path, as({ body }));
    expect((await kit.call('post', path, as({ body, status: 409 }))).message).toMatch(/same name/);
    const { id } = (await manage(event.id)).ticketTypes.find((x: any) => x.name === 'Balcony');
    await kit.call('patch', `/store/manage/tickets/${id}`, as({ body: { ...body, name: 'General' }, status: 409 }));
    await kit.call('patch', `/store/manage/tickets/${id}`, as({ body: { ...body, price: 300 } }));
    expect((await manage(event.id)).ticketTypes.find((x: any) => x.id === id).price).toBe(300);
    await kit.call('delete', `/store/manage/tickets/${id}`, as());
    await kit.buy(event);
    await kit.call('delete', `/store/manage/tickets/${event.tickets[0]}`, as({ status: 409 }));
  });

  it('changes only the order form', async () => {
    const event = await kit.publish({ settings: { pin: true } });
    const form = { questions: [{ id: 'q', text: 'Meal?', kind: 'one', choices: ['Veg', 'Fish'], required: true, when: 'before', to: null }], each: false, canEdit: true, minutes: 20, formNote: 'Hi' };
    await kit.call('patch', `/store/manage/events/${event.id}/form`, as({ body: form }));
    expect((await manage(event.id)).settings).toMatchObject({ pin: true, minutes: 20, questions: [{ text: 'Meal?' }] });
    await kit.call('patch', `/store/manage/events/${event.id}/form`, as({ body: { ...form, questions: [{ ...form.questions[0], choices: ['Veg'] }] }, status: 400 }));
  });

  it('shows a published photo to all, and a draft\'s to staff', async () => {
    const event = await kit.publish();
    const { imageId } = await kit.prisma.event.findUniqueOrThrow({ where: { slug: event.id } });
    const see = (path: string, token?: string) => { const ask = request(kit.app.getHttpServer()).get(`/api/v1${path}`); return token ? ask.set('Authorization', `Bearer ${token}`) : ask; };
    await see(`/photos/${imageId}`).expect(200).expect('Content-Type', /image\/png/);
    await kit.call('post', `/store/manage/events/${event.id}/unpublish`, as());
    await see(`/photos/${imageId}`).expect(404);
    await see(`/store/manage/photos/${imageId}`, kit.organizer).expect(200);
  });

  describe('bookings', () => {
    it('lists, searches and exports them', async () => {
      const event = await kit.publish();
      const { BUYER } = await import('./store-kit.js');
      const order = await kit.buy(event, { buyer: { ...BUYER, name: '=HYPERLINK("x")' } });
      await kit.hold(event); // not paid, so not a booking yet
      const all = await kit.call('get', `/store/manage/events/${event.id}/bookings`, as());
      expect(all).toMatchObject([{ id: order.id, status: 'paid', total: 50_000, people: 1, arrived: 0, tickets: 'General × 1', paidBy: 'online' }]);
      expect(await kit.call('get', `/store/manage/events/${event.id}/bookings?q=nobody`, as())).toEqual([]);
      expect((await kit.call('get', '/store/manage/bookings', as())).map((x: any) => x.id)).toContain(order.id);
      const csv = await request(kit.app.getHttpServer()).get(`/api/v1/store/manage/events/${event.id}/bookings.csv`).set('Authorization', `Bearer ${kit.organizer}`).expect(200);
      expect(csv.text).toContain(order.code);
      expect(csv.text).toContain(`"'=HYPERLINK(""x"")"`); // a spreadsheet must not run it
    });

    it('cancels, then marks as refunded', async () => {
      const order = await kit.buy(await kit.publish());
      const act = (what: string, status = 200) => kit.call('post', `/store/manage/bookings/${order.id}/${what}`, as({ status }));
      await act('tickets');
      expect((await kit.mails(order.id)).filter((x) => x === 'tickets.delivered')).toHaveLength(2);
      await act('refunded', 404);
      await act('cancel');
      await act('cancel', 404);
      await act('tickets', 400);
      expect(await kit.order(order.token)).toMatchObject({ status: 'refund_due' });
      await act('refunded');
      expect((await kit.order(order.token)).status).toBe('refunded');
      expect(await kit.mails(order.id)).toEqual(expect.arrayContaining(['booking.cancelled', 'refund.updated']));
    });

    it('still lists a free booking after it is cancelled, but no hold that was given up', async () => {
      const event = await kit.publish({ tickets: [ticket('Free', 0), ticket('Paid', 100)] });
      const free = await kit.buy(event);
      await kit.call('post', `/store/manage/bookings/${free.id}/cancel`, as());
      const held = await kit.hold(event, { items: [{ ticketTypeId: event.tickets[1], count: 1 }] });
      await kit.call('post', '/store/orders/current/cancel', { order: held.token });
      expect(await kit.call('get', `/store/manage/events/${event.id}/bookings`, as())).toMatchObject([{ id: free.id, status: 'cancelled' }]);
    });

    it('keeps a note about a customer', async () => {
      const order = await kit.buy(await kit.publish());
      const path = `/store/manage/bookings/${order.id}/customer-note`;
      await kit.call('put', path, as({ body: { note: ' Likes the aisle ' } }));
      expect(await kit.call('get', path, as())).toEqual({ note: 'Likes the aisle' });
      await kit.call('put', path, as({ body: { note: '' } }));
      expect(await kit.call('get', path, as())).toEqual({ note: '' });
    });
  });

  describe('guest lists and phone bookings', () => {
    const lists = (id: string) => kit.call('get', `/store/manage/events/${id}/guest-lists`, as());
    const change = (id: string, body: object, status = 200) => kit.call('post', `/store/manage/events/${id}/guest-lists`, as({ body, status }));

    it('keeps a free list within its size', async () => {
      const event = await kit.publish();
      await change(event.id, { do: 'save', name: 'Family', most: 3 });
      const [{ id }] = await lists(event.id);
      await change(event.id, { do: 'add', id, guests: [{ name: 'Mira', email: '', plus: 1 }] });
      await change(event.id, { do: 'add', id, guests: [{ name: 'Dev', email: '', plus: 1 }] }, 400);
      const [{ guests }] = await lists(event.id);
      expect(guests.map((x: any) => x.name)).toEqual(['Mira']);
      await change(event.id, { do: 'remove', id, guest: guests[0].id });
      await change(event.id, { do: 'delete', id });
      expect(await lists(event.id)).toEqual([]);
    });

    it('books by phone: with a link, collected by the team, or cancelled', async () => {
      const event = await kit.publish({ capacity: 3 });
      const book = (more: object = {}, status = 200) => change(event.id, {
        do: 'paid', contactName: 'Ravi', contactPhone: '9876543210', contactEmail: 'ravi@example.com', slotId: event.slots[0], payMinutes: 60,
        items: [{ ticketTypeId: event.tickets[0], quantity: 1, unitPriceMinor: 40_000 }], ...more,
      }, status);
      const link = await book();
      const token = link.payUrl.split('/').at(-1);
      expect(await kit.order(token)).toMatchObject({ status: 'pending', total: 40_000 });
      await kit.call('post', '/store/orders/current/pay-test', { order: token });
      expect((await kit.order(token)).status).toBe('paid');

      const later = await book();
      await change(event.id, { do: 'link', id: later.id });
      await change(event.id, { do: 'collect', id: later.id, paidBy: 'upi' });
      await change(event.id, { do: 'tickets', id: later.id });
      await change(event.id, { do: 'cancel', id: later.id }, 400);

      const unpaid = async () => (await kit.call('get', '/store/manage/bookings/unpaid', { as: kit.organizer })).filter((x: any) => x.eventId === event.id).map((x: any) => [x.id, x.status, x.event]);
      expect(await unpaid()).toEqual([]); // both have paid
      const gone = await book();
      expect(await unpaid()).toEqual([[gone.id, 'unpaid', event.payload.event.title]]);
      await book({}, 409); // all three places are taken
      await change(event.id, { do: 'cancel', id: gone.id });
      const cash = await book({ collect: true, paidBy: 'cash' });
      expect(cash.payUrl).toBe('');

      const holds = (await lists(event.id)).flatMap((x: any) => x.holds);
      expect(Object.fromEntries(holds.map((x: any) => [x.id, [x.status, x.paidBy]]))).toEqual({
        [link.id]: ['paid', 'online'], [later.id]: ['paid', 'upi'], [gone.id]: ['cancelled', ''], [cash.id]: ['paid', 'cash'],
      });
    });

    it('sends online money back when the team was already paid', async () => {
      const event = await kit.publish();
      const { id, payUrl } = await change(event.id, { do: 'paid', contactName: 'Ravi', contactPhone: '9876543210', contactEmail: 'ravi@example.com', slotId: event.slots[0], payMinutes: 60, items: [{ ticketTypeId: event.tickets[0], quantity: 1, unitPriceMinor: 40_000 }] });
      const token = payUrl.split('/').at(-1);
      const { checkout } = await kit.order(token);
      await change(event.id, { do: 'collect', id, paidBy: 'cash' });
      await kit.paid(checkout.orderId, 40_000);
      const order = await kit.order(token);
      expect(order).toMatchObject({ status: 'paid', tickets: [{ position: 1 }] });
      expect(await kit.prisma.refund.findMany({ where: { bookingId: order.id } })).toMatchObject([{ status: 'PROCESSED', amountMinor: 40_000 }]);
    });
  });
});
