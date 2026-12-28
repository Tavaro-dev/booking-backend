import type { AddressInfo, Server } from 'node:net';
import { WebSocket } from 'ws';
import { openStore, type Kit } from './store-kit.js';

describe('Team and gate (e2e)', () => {
  let kit: Kit;
  let ours: string;
  let other: { slot: string; code: string; token: string };
  const email = (name: string) => `${name}-${Date.now()}@kit.local`;

  beforeAll(async () => {
    kit = await openStore();
    // A second organizer with an event of its own tonight, and one ticket sold.
    const event = await kit.publish();
    const order = await kit.buy(event);
    const owner = await kit.prisma.user.findUniqueOrThrow({ where: { email: 'customer@booking.local' } });
    const organizer = await kit.prisma.organizer.upsert({
      where: { slug: 'kit-other' }, update: {},
      create: { slug: 'kit-other', name: 'Other', ownerUserId: owner.id, status: 'ACTIVE' },
    });
    ours = (await kit.prisma.event.findUniqueOrThrow({ where: { slug: event.id } })).organizerId;
    await kit.prisma.event.update({ where: { slug: event.id }, data: { organizerId: organizer.id } });
    other = { slot: event.slots[0], code: order.tickets[0].code, token: order.token };
  });
  afterAll(async () => {
    await kit.prisma.event.updateMany({ where: { organizer: { slug: 'kit-other' } }, data: { organizerId: ours } });
    await kit.prisma.organizer.deleteMany({ where: { slug: 'kit-other' } });
    await kit.close();
  });

  const scan = (slot: string, code: string, as = kit.gate) => kit.call('post', `/store/gate/slots/${slot}/check-in`, { as, body: { code } });
  const guests = async (slot: string, search = '') => (await kit.call('post', `/store/gate/slots/${slot}/guests`, { as: kit.gate, body: { search } })).guests;

  it('lets each ticket in once, on its own date', async () => {
    const { day } = await import('./store-kit.js');
    const event = await kit.publish({ startsAt: [day(1), day(2)] });
    const order = await kit.buy(event, { items: [{ ticketTypeId: event.tickets[0], count: 2 }] });
    const [one, two] = order.tickets.map((x: any) => x.code);
    const [tonight, tomorrow] = event.slots;
    expect((await scan(tomorrow, one)).outcome).toBe('wrong-date');
    expect(await scan(tonight, one)).toMatchObject({ outcome: 'enter', guest: 'Asha Rao' });
    expect(await scan(tonight, one)).toMatchObject({ outcome: 'used', of: 2 });
    expect((await scan(tonight, 'R7536K2JNPCS5WED')).outcome).toBe('unknown');
    expect((await scan(tonight, 'https://example.com')).outcome).toBe('unknown');
    const both = await Promise.all([1, 2, 3].map(() => scan(tonight, two)));
    expect(both.filter((x) => x.outcome === 'enter')).toHaveLength(1);
    const [slot] = [await kit.call('get', `/store/gate/slots/${tonight}`, { as: kit.gate })];
    expect(slot).toMatchObject({ arrived: 2, sold: 2 });
  });

  it('turns away a cancelled booking', async () => {
    const event = await kit.publish();
    const order = await kit.buy(event);
    await kit.call('post', `/store/manage/bookings/${order.id}/cancel`, { as: kit.organizer });
    expect((await scan(event.slots[0], order.tickets[0].code)).outcome).toBe('cancelled');
    expect(await guests(event.slots[0])).toEqual([]);
  });

  it('finds guests by name, phone and code, and marks them in or out', async () => {
    const event = await kit.publish({ lists: [{ name: 'Press', most: null, guests: [{ name: 'Mira', email: '', plus: 1 }] }] });
    const order = await kit.buy(event);
    const slot = event.slots[0];
    for (const search of ['asha', '98765 43210', order.code]) expect((await guests(slot, search)).map((x: any) => x.name)).toEqual(['Asha Rao']);
    const [mira] = await guests(slot, 'mira');
    expect([mira.list, mira.tickets.length]).toEqual(['Press', 2]);
    const [asha] = await guests(slot, 'asha');
    const mark = (tickets: string[], arrived: boolean) => kit.call('put', `/store/gate/slots/${slot}/arrivals`, { as: kit.gate, body: { tickets, arrived } });
    const all = [asha.tickets[0].id, mira.tickets[0].id];
    expect((await mark(all, true)).sort()).toEqual([...all].sort());
    expect(await kit.call('get', `/store/gate/slots/${slot}`, { as: kit.gate })).toMatchObject({ arrived: 1, listArrived: 1, listed: 2 });
    expect((await scan(slot, order.tickets[0].code)).outcome).toBe('used');
    await mark(all, false);
    expect((await scan(slot, order.tickets[0].code)).outcome).toBe('enter');
  });

  it("keeps the gate to its own organizer's guests", async () => {
    expect((await kit.call('get', '/store/gate/slots', { as: kit.gate })).map((x: any) => x.id)).not.toContain(other.slot);
    expect((await kit.call('get', `/store/gate/slots/${other.slot}`, { as: kit.gate }))?.id).toBeUndefined();
    await kit.call('post', `/store/gate/slots/${other.slot}/guests`, { as: kit.gate, body: { search: '' }, status: 404 });
    await kit.call('put', `/store/gate/slots/${other.slot}/arrivals`, { as: kit.gate, body: { tickets: [], arrived: true }, status: 404 });
    expect((await scan(other.slot, other.code)).outcome).toBe('unknown');
    expect((await kit.order(other.token)).status).toBe('paid');
  });

  it('tells every open scanner about each arrival', async () => {
    const event = await kit.publish();
    const order = await kit.buy(event);
    await kit.app.listen(0, '127.0.0.1');
    const { port } = (kit.app.getHttpServer() as unknown as Server).address() as AddressInfo;
    const listen = (token: string, slotId: string) => {
      const socket = new WebSocket(`ws://127.0.0.1:${port}/api/v1/store/gate/live`, { headers: { Authorization: `Bearer ${token}` } });
      const heard: any[] = [];
      const closed = new Promise<number>((done) => socket.on('close', done));
      socket.on('open', () => socket.send(JSON.stringify({ slotId })));
      socket.on('message', (raw: Buffer) => heard.push(JSON.parse(raw.toString())));
      return { socket, heard, closed };
    };
    const mine = listen(kit.gate, event.slots[0]);
    await vi.waitFor(() => expect(mine.heard).toHaveLength(1), 5000);
    await scan(event.slots[0], order.tickets[0].code);
    await vi.waitFor(() => expect(mine.heard).toContainEqual(expect.objectContaining({ type: 'arrivals', arrived: true })), 5000);
    mine.socket.close();
    expect(await listen(kit.gate, other.slot).closed).toBe(4404);
    expect(await listen('not-a-token', event.slots[0]).closed).toBe(4401);
  });

  describe('the team', () => {
    const add = async (role: string) => {
      const who = email(role);
      kit.people.push(who);
      const { password } = await kit.call('post', '/store/staff', { as: kit.admin, body: { name: 'New Person', email: who, role } });
      const { id } = await kit.prisma.user.findUniqueOrThrow({ where: { email: who } });
      return { id, who, password };
    };
    const set = (id: string, active: boolean, status = 200) => kit.call('patch', `/store/staff/${id}`, { as: kit.admin, body: { active }, status });

    it('adds someone who can sign in and do only their job', async () => {
      const { who, password } = await add('gate');
      const token = await kit.signIn(who, password);
      expect((await kit.call('get', '/store/me', { as: token })).role).toBe('gate');
      await kit.call('get', '/store/gate/slots', { as: token });
      await kit.call('get', '/store/manage/events', { as: token, status: 403 });
      await kit.call('post', '/store/staff', { as: kit.admin, body: { name: 'Again', email: who, role: 'gate' }, status: 409 });
      expect((await kit.call('get', '/store/staff', { as: kit.admin })).map((x: any) => x.email)).toContain(who);
    });

    it('closes and reopens an account, and gives a new password', async () => {
      const { id, who, password } = await add('organizer');
      const token = await kit.signIn(who, password);
      await set(id, false);
      await kit.call('get', '/store/me', { as: token, status: 401 });
      await set(id, true);
      const { password: next } = await kit.call('post', `/store/staff/${id}/password`, { as: kit.admin });
      await kit.call('post', '/auth/login', { body: { email: who, password }, status: 401 });
      await kit.signIn(who, next);
    });

    it('never reaches a customer, or yourself', async () => {
      const { id } = await kit.prisma.user.findUniqueOrThrow({ where: { email: 'customer@booking.local' } });
      await set(id, false, 404);
      expect((await kit.prisma.user.findUniqueOrThrow({ where: { id } })).status).toBe('ACTIVE');
      await set((await kit.call('get', '/store/me', { as: kit.admin })).id, false, 400);
    });
  });
});
