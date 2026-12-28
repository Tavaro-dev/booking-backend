import { ConfigService } from '@nestjs/config';
import request from 'supertest';
import { MailOutboxService } from '../src/auth/mail-outbox.service.js';
import { CleanupService } from '../src/infrastructure/jobs/cleanup.service.js';
import { BUYER, openStore, ticket, type Kit } from './store-kit.js';

const NEW = 'AnotherPassword123!';

describe('Who may do what, signing in, and customer data (e2e)', () => {
  let kit: Kit;
  let config: ConfigService;
  const limit = process.env.AUTH_THROTTLE_LIMIT;
  beforeAll(async () => { process.env.AUTH_THROTTLE_LIMIT = '1000'; kit = await openStore(); config = kit.app.get(ConfigService); });
  afterEach(() => vi.restoreAllMocks());
  afterAll(async () => {
    if (limit === undefined) delete process.env.AUTH_THROTTLE_LIMIT;
    else process.env.AUTH_THROTTLE_LIMIT = limit;
    await kit?.close();
  });

  let n = 0;
  async function teammate(role: 'organizer' | 'gate' = 'organizer') {
    const email = `team-${Date.now()}-${(n += 1)}@example.com`;
    kit.people.push(email);
    const { password } = await kit.call('post', '/store/staff', { as: kit.admin, body: { name: 'Tara Team', email, role } });
    const { id } = (await kit.call('get', '/store/staff', { as: kit.admin })).find((x: any) => x.email === email);
    return { id, email, password };
  }
  const login = (email: string, password: string, ip: string) =>
    request(kit.app.getHttpServer()).post('/api/v1/auth/login').set('x-guest-ip', ip).send({ email, password });
  const settings = (values: Record<string, unknown>) => {
    const get = config.get.bind(config);
    vi.spyOn(config, 'get').mockImplementation(((key: string) => (key in values ? values[key] : get(key))) as never);
  };

  describe('what an admin can switch off', () => {
    it('stops cancelling, refunds and downloads for one person, and gives them back', async () => {
      const person = await teammate();
      const as = await kit.signIn(person.email, person.password);
      const event = await kit.publish();
      const [one, two] = [await kit.buy(event), await kit.buy(event)];
      const powers = (blocked: string[], how: object = { as: kit.admin }) => kit.call('patch', `/store/staff/${person.id}/powers`, { body: { blocked }, ...how });
      const csv = (status: number) => kit.call('get', `/store/manage/events/${event.id}/bookings.csv`, { as, status });
      expect(await kit.call('get', '/store/me', { as })).toMatchObject({ role: 'organizer', blocked: [] }); // as it always was
      await csv(200);

      await powers(['cancel', 'refund', 'export']);
      expect((await kit.call('get', '/store/me', { as })).blocked).toEqual(['cancel', 'refund', 'export']);
      expect((await kit.call('get', '/store/staff', { as: kit.admin })).find((x: any) => x.id === person.id).blocked).toHaveLength(3);
      await kit.call('post', `/store/manage/bookings/${one.id}/cancel`, { as, status: 403 });
      await kit.call('post', `/store/manage/events/${event.id}/cancel`, { as, status: 403 });
      await kit.call('get', '/store/manage/bookings', { as, status: 403 });
      await csv(403);
      await kit.call('get', `/store/manage/events/${event.id}/bookings`, { as }); // looking is fine

      await powers(['refund']);
      await kit.call('post', `/store/manage/bookings/${one.id}/cancel`, { as });
      for (const path of ['refund', 'refunded']) await kit.call('post', `/store/manage/bookings/${one.id}/${path}`, { as, status: 403 });
      await kit.call('post', `/store/manage/events/${event.id}/refunds`, { as, status: 403 });
      await powers([]);
      await kit.call('post', `/store/manage/bookings/${one.id}/refund`, { as });
      expect((await kit.order(two.token)).status).toBe('paid');
    });

    it('is only for admins, only for the office, and only for these three', async () => {
      const [office, gate] = [await teammate(), await teammate('gate')];
      const powers = (id: string, status: number, how: object = {}) => kit.call('patch', `/store/staff/${id}/powers`, { as: kit.admin, body: { blocked: ['cancel'] }, status, ...how });
      await powers(office.id, 403, { as: kit.organizer });
      await powers(gate.id, 404);
      await powers(office.id, 400, { body: { blocked: ['everything'] } });
    });
  });

  describe('signing in', () => {
    it('shuts out the address that guesses, not the person', async () => {
      const { email, password } = await teammate();
      for (let i = 0; i < 5; i += 1) await login(email, 'wrong password', '203.0.113.7').expect(401);
      await login(email, password, '203.0.113.7').expect(401);
      await login(email, password, '203.0.113.8').expect(200);
    });

    it('shuts everyone out for a while after very many guesses from everywhere', async () => {
      const { id, email, password } = await teammate();
      await kit.prisma.user.update({ where: { id }, data: { failedLogins: 49 } });
      await login(email, 'wrong password', '203.0.113.9').expect(401);
      await login(email, password, '203.0.113.10').expect(401);
      await kit.prisma.user.update({ where: { id }, data: { lockedUntil: new Date(Date.now() - 1) } });
      await login(email, password, '203.0.113.10').expect(200);
    });

    it('lets them in straight after a new password, even when shut out', async () => {
      const { id, email } = await teammate();
      for (let i = 0; i < 5; i += 1) await login(email, 'wrong password', '203.0.113.11').expect(401);
      await kit.prisma.user.update({ where: { id }, data: { lockedUntil: new Date(Date.now() + 60_000) } });
      await kit.call('post', '/auth/forgot-password', { body: { email } });
      const { token } = kit.app.get(MailOutboxService).latestFor(email, 'PASSWORD_RESET')!;
      await kit.call('post', '/auth/reset-password', { body: { token, password: NEW } });
      await login(email, NEW, '203.0.113.11').expect(200);
    });

    it('keeps no codes in memory outside tests', async () => {
      settings({ NODE_ENV: 'production' });
      const { email } = await teammate();
      await kit.call('post', '/auth/forgot-password', { body: { email } });
      expect(kit.app.get(MailOutboxService).latestFor(email, 'PASSWORD_RESET')).toBeUndefined();
    });

    it('asks staff for the code from their email when that is switched on', async () => {
      const { id, email, password } = await teammate('gate');
      settings({ STAFF_LOGIN_CODE: 'true' });
      const first = async () => (await login(email, password, '203.0.113.12').expect(200)).body.data as { codeNeeded: true; challenge: string };
      const mailed = () => kit.app.get(MailOutboxService).latestFor(email, 'LOGIN_CODE')!.token;
      const second = (challenge: string, code: string, status?: number) => kit.call('post', '/auth/login/code', { body: { challenge, code }, status });
      const step = await first();
      expect(Object.keys(step).sort()).toEqual(['challenge', 'codeNeeded']); // nothing that opens the account
      const code = mailed();
      const other = code === '111111' ? '222222' : '111111';
      await second(step.challenge, other, 401);
      const { accessToken } = await second(step.challenge, ` ${code.slice(0, 3)} ${code.slice(3)}`);
      expect((await kit.call('get', '/store/me', { as: accessToken })).id).toBe(id);
      await second(step.challenge, code, 401); // works once

      const again = await first();
      for (let i = 0; i < 5; i += 1) await second(again.challenge, mailed() === '111111' ? '222222' : '111111', 401);
      await second(again.challenge, mailed(), 401); // too many guesses
      const late = await first();
      await kit.prisma.authToken.updateMany({ where: { userId: id, type: 'LOGIN_CODE' }, data: { expiresAt: new Date() } });
      await second(late.challenge, mailed(), 401);
      await kit.call('post', '/auth/login/code', { body: { challenge: late.challenge, code: 'abc' }, status: 400 });
      expect((await login('customer@booking.local', process.env.SEED_USER_PASSWORD ?? 'DevPassword123!', '203.0.113.12').expect(200)).body.data.accessToken).toBeTruthy(); // customers don't need it
    });
  });

  it('sells and shows nothing of a suspended organizer', async () => {
    const event = await kit.publish({ settings: { access: 'password', password: 'lotus' } });
    const open = await kit.publish();
    const row = await kit.prisma.event.findUniqueOrThrow({ where: { id: event.eventId } });
    const is = (status: 'ACTIVE' | 'SUSPENDED') => kit.prisma.organizer.update({ where: { id: row.organizerId }, data: { status } });
    const feed = async () => (await kit.call('get', '/store/landing')).map((x: any) => x.id);
    expect(await feed()).toContain(open.id);
    await is('SUSPENDED');
    try {
      expect(await feed()).not.toContain(open.id);
      await kit.hold(open, {}, { status: 400 });
      await kit.call('post', `/store/events/${event.id}/password`, { body: { password: 'lotus' }, status: 400 });
    } finally {
      await is('ACTIVE');
    }
    await kit.hold(open);
    await kit.call('post', `/store/events/${event.id}/password`, { body: { password: 'lotus' } });
  });

  it('prices with the fee from the settings, on the page and at checkout', async () => {
    settings({ BOOKING_FEE_PERCENT: 5, BOOKING_FEE_GST_PERCENT: 18 });
    const event = await kit.publish({ tickets: [ticket('Fee', 50_000, {}, { fee: true })] });
    expect((await kit.call('get', `/store/events/${event.id}`)).settings.fee).toEqual({ percent: 5, gst: 18 });
    expect((await kit.hold(event)).total).toBe(50_000 + 2_950);
    vi.restoreAllMocks();
    expect((await kit.hold(event)).total).toBe(50_000 + 1_180); // 2% and 18% when nobody set it
  });

  it("never writes over a change someone else made meanwhile", async () => {
    const event = await kit.publish();
    const { version, ticketTypes } = await kit.call('get', `/store/manage/events/${event.id}`, { as: kit.organizer });
    const mine = { ...event.payload, id: event.id, tickets: [ticket('General', 60_000, { id: ticketTypes[0].id })] };
    await kit.send({ ...mine, version });
    await kit.send({ ...mine, version, tickets: [ticket('General', 70_000, { id: ticketTypes[0].id })] }, 409);
    const now = await kit.call('get', `/store/manage/events/${event.id}`, { as: kit.organizer });
    expect(now.ticketTypes[0].price).toBe(60_000);
    await kit.buy(event); // selling is not a change
    for (const go of ['unpublish', 'publish']) await kit.call('post', `/store/manage/events/${event.id}/${go}`, { as: kit.organizer }); // nor is this
    const saved = await kit.send({ ...mine, version: now.version });
    const details = (from: string, status: number) => kit.call('patch', `/store/manage/events/${event.id}`, { as: kit.organizer, body: { title: 'New name', description: 'd', about: 'a', venue: 'v', category: 'c', imageAlt: 'i', version: from }, status });
    await details(now.version, 409);
    await details(saved.version, 200);
    await kit.send(mine); // pages that don't know of versions go on as before
  });

  describe('customer data', () => {
    it('removes one customer everywhere and keeps the sale', async () => {
      const event = await kit.publish();
      const email = `gone-${Date.now()}@example.com`;
      const order = await kit.buy(event, { buyer: { ...BUYER, email } });
      const other = await kit.buy(event);
      const erase = (how: object) => kit.call('delete', `/store/manage/customers/${order.id}`, how);
      await kit.call('put', `/store/manage/bookings/${order.id}/customer-note`, { as: kit.organizer, body: { note: 'VIP' } });
      await erase({ as: kit.organizer, status: 403 });
      await erase({ as: kit.admin, status: 400 }); // they are still coming
      await kit.prisma.eventSlot.updateMany({ where: { eventId: event.eventId }, data: { startsAt: new Date(Date.now() - 86_400_000) } });
      await erase({ as: kit.admin });
      const row = await kit.prisma.booking.findUniqueOrThrow({ where: { id: order.id } });
      expect(row).toMatchObject({ buyerName: 'Removed', buyerEmail: null, buyerPhone: null, buyerAddress: null, buyerCity: null, tokenHash: null, totalMinor: 50_000, status: 'CONFIRMED' });
      expect(await kit.mails(order.id)).toEqual([]);
      expect(await kit.prisma.customerNote.count({ where: { customer: email } })).toBe(0);
      const list = await kit.call('get', `/store/manage/events/${event.id}/bookings`, { as: kit.organizer });
      expect(JSON.stringify(list)).not.toContain(email);
      expect(list).toHaveLength(2);
      expect((await kit.order(other.token)).buyer.name).toBe(BUYER.name);
    });

    it('clears old sign-ins, codes, messages, addresses and unused photos, and nothing else', async () => {
      const { prisma } = kit;
      const event = await kit.publish();
      const order = await kit.buy(event);
      const old = new Date(Date.now() - 100 * 86_400_000);
      const { id } = await teammate();
      const session = (expiresAt: Date) => prisma.authSession.create({ data: { userId: id, familyId: id, refreshTokenHash: `t-${Math.random()}`, expiresAt } });
      const [dead, live] = [await session(old), await session(new Date(Date.now() + 86_400_000))];
      const code = await prisma.authToken.create({ data: { userId: id, type: 'PASSWORD_RESET', tokenHash: `t-${Math.random()}`, expiresAt: old } });
      const message = await prisma.paymentWebhookEvent.create({ data: { providerEventId: `kit-${Math.random()}`, eventType: 'x', payload: {}, processedAt: old } });
      const photo = await prisma.eventImage.create({ data: { type: 'image/png', bytes: Buffer.from('x'), createdAt: old } });
      const { imageId } = await prisma.event.findUniqueOrThrow({ where: { id: event.eventId } });
      await prisma.eventImage.update({ where: { id: imageId! }, data: { createdAt: old } }); // old, but in use
      await prisma.booking.update({ where: { id: order.id }, data: { holdIp: '203.0.113.1', createdAt: old } });
      const fresh = await prisma.eventImage.create({ data: { type: 'image/png', bytes: Buffer.from('x') } });
      await kit.app.get(CleanupService).clean();
      expect([
        await prisma.authSession.findUnique({ where: { id: dead.id } }), await prisma.authToken.findUnique({ where: { id: code.id } }),
        await prisma.paymentWebhookEvent.findUnique({ where: { id: message.id } }), await prisma.eventImage.findUnique({ where: { id: photo.id } }),
      ]).toEqual([null, null, null, null]);
      expect(await prisma.authSession.count({ where: { id: live.id } })).toBe(1);
      expect(await prisma.eventImage.count({ where: { id: { in: [imageId!, fresh.id] } } })).toBe(2);
      expect(await prisma.booking.findUniqueOrThrow({ where: { id: order.id } })).toMatchObject({ holdIp: null, buyerName: BUYER.name, status: 'CONFIRMED' });
      await prisma.eventImage.delete({ where: { id: fresh.id } });
    });
  });
});
