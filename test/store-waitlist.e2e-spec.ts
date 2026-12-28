import { WaitlistService } from '../src/store/waitlist.service.js';
import { openStore, ticket, type Kit } from './store-kit.js';

const WAIT = { open: true, on: null, auto: true, minutes: 60, most: null, each: 2, phone: false, joined: '', offered: '' };

describe('Waitlist (e2e)', () => {
  let kit: Kit;
  beforeAll(async () => { kit = await openStore(); });
  afterAll(() => kit?.close());
  type Event = Awaited<ReturnType<Kit['publish']>>;
  const full = async (waitlist: object = {}, more: object = {}) => {
    const event = await kit.publish({ capacity: 1, settings: { waitlist: { ...WAIT, ...waitlist } }, ...more });
    const sold = await kit.buy(event);
    return { event, sold };
  };
  const join = (event: Event, email: string, more: object = {}, status?: number, pass?: string) =>
    kit.call('post', `/store/events/${event.id}/waitlist`, { status, pass, body: { slotId: event.slots[0], ticketTypeId: event.tickets[0], count: 1, name: email.split('@')[0], email, ...more } });
  const list = (event: Event) => kit.call('get', `/store/manage/events/${event.id}/waitlist`, { as: kit.organizer });
  const states = async (event: Event) => Object.fromEntries((await list(event)).map((x: any) => [x.name, x.state]));
  const free = (code: string) => kit.prisma.booking.update({ where: { code }, data: { status: 'REFUNDED' } });
  const offerFreed = () => kit.app.get(WaitlistService, { strict: false }).offerFreed();
  const offer = (id: string, status?: number) => kit.call('post', `/store/manage/waitlist/${id}/offer`, { as: kit.organizer, status });

  it('takes people only while the tickets are gone', async () => {
    const event = await kit.publish({ capacity: 1, settings: { waitlist: WAIT } });
    expect((await join(event, 'a@example.com', {}, 409)).message).toContain('on sale now');
    await kit.buy(event);
    expect(await join(event, 'a@example.com')).toEqual({ joined: true });
    await join(event, 'A@example.com'); // twice is once
    expect(await list(event)).toHaveLength(1);
    await join(event, 'b@example.com', { count: 3 }, 400);
    await join(event, 'nonsense', {}, 400);
    const none = await kit.publish({ capacity: 1 });
    await kit.buy(none);
    await join(none, 'a@example.com', {}, 400);
  });

  it('can be joined while a freed place is kept for someone else', async () => {
    const { event, sold } = await full();
    await join(event, 'first@example.com');
    await free(sold.code);
    expect(await join(event, 'second@example.com')).toEqual({ joined: true });
    expect(await list(event)).toHaveLength(2);
  });

  it('keeps to its limits', async () => {
    const { event } = await full({ most: 1, phone: true });
    await join(event, 'a@example.com', {}, 400);
    await join(event, 'a@example.com', { phone: '9876543210' });
    expect((await join(event, 'b@example.com', { phone: '9876543210' }, 409)).message).toBe('The waitlist is full.');
  });

  it('asks for the password first', async () => {
    const event = await kit.publish({ capacity: 1, settings: { access: 'password', password: 'lake', waitlist: WAIT } });
    await join(event, 'a@example.com', {}, 400);
  });

  it('gives a freed place to the first in line, and to nobody who walks in', async () => {
    const { event, sold } = await full();
    await join(event, 'first@example.com');
    await join(event, 'second@example.com');
    await free(sold.code);
    expect((await kit.call('get', `/store/events/${event.id}`)).slots[0]).toMatchObject({ left: 0 });
    expect((await kit.hold(event, {}, { status: 409 })).message).toContain('waitlist first');
    await Promise.all([offerFreed(), offerFreed()]); // two servers at once
    expect(await states(event)).toEqual({ first: 'offered', second: 'waiting' });
    const booking = await kit.prisma.booking.findFirstOrThrow({ where: { eventId: event.eventId, status: 'RESERVED' }, include: { guestListHold: true } });
    expect(booking).toMatchObject({ buyerEmail: 'first@example.com', totalMinor: 50_000 });
    await kit.call('post', '/store/orders/current/pay-test', { order: booking.guestListHold!.payToken! });
    expect(await states(event)).toEqual({ first: 'booked', second: 'waiting' });
  });

  it('moves on to the next one when an offer runs out', async () => {
    const { event, sold } = await full();
    await join(event, 'first@example.com');
    await join(event, 'second@example.com');
    await free(sold.code);
    await offerFreed();
    await kit.prisma.booking.updateMany({ where: { eventId: event.eventId, status: 'RESERVED' }, data: { status: 'EXPIRED', expiresAt: new Date(Date.now() - 1000) } });
    await offerFreed();
    expect(await states(event)).toEqual({ first: 'missed', second: 'offered' });
  });

  it('waits for the team when it should', async () => {
    const { event, sold } = await full({ auto: false });
    await join(event, 'a@example.com');
    const [{ id }] = await list(event);
    expect((await offer(id, 409)).message).toContain('not enough'); // still full, so they keep their place in line
    expect(await states(event)).toEqual({ a: 'waiting' });
    await free(sold.code);
    await offerFreed();
    expect(await states(event)).toEqual({ a: 'waiting' });
    await offer(id);
    expect(await list(event)).toMatchObject([{ state: 'offered', until: expect.any(String) }]);
    await offer(id, 400);
    await kit.call('delete', `/store/manage/waitlist/${id}`, { as: kit.organizer, status: 400 });
    await kit.call('get', `/store/manage/events/${event.id}/waitlist`, { as: kit.gate, status: 403 });
  });

  it('keeps one ticket back without stopping the others', async () => {
    const event = await kit.publish({ capacity: 10, settings: { waitlist: { ...WAIT, on: ['gold'] } }, tickets: [ticket('Gold', 50_000, { quantity: 1 }), ticket('Silver', 20_000)] });
    const sold = await kit.buy(event);
    await join(event, 'a@example.com', { ticketTypeId: event.tickets[1] }, 400);
    await join(event, 'a@example.com');
    await free(sold.code);
    expect((await kit.call('get', `/store/events/${event.id}`)).slots[0]).toMatchObject({ left: 10, kept: [event.tickets[0]] });
    await kit.hold(event, {}, { status: 409 });
    await kit.buy(event, { items: [{ ticketTypeId: event.tickets[1], count: 1 }] });
    const [{ id }] = await list(event);
    await kit.call('delete', `/store/manage/waitlist/${id}`, { as: kit.organizer });
    expect(await list(event)).toEqual([]);
    await kit.buy(event);
  });

  it('holds a free ticket until the guest takes it', async () => {
    const { event, sold } = await full({}, { tickets: [ticket('Free', 0)] });
    await join(event, 'a@example.com');
    await free(sold.code);
    await offerFreed();
    expect(await states(event)).toEqual({ a: 'offered' });
    const { guestListHold } = await kit.prisma.booking.findFirstOrThrow({ where: { eventId: event.eventId, buyerEmail: 'a@example.com' }, include: { guestListHold: true } });
    await kit.call('post', '/store/orders/current/take', { order: guestListHold!.payToken! });
    expect(await states(event)).toEqual({ a: 'booked' });
  });
});
