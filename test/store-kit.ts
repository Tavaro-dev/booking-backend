import type { INestApplication } from '@nestjs/common';
import { WsAdapter } from '@nestjs/platform-ws';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { AppModule } from '../src/app.module.js';
import { configureApp } from '../src/app.setup.js';
import { checkoutSignature, hmacSha256Hex } from '../src/payments/razorpay.signatures.js';
import { PrismaService } from '../src/prisma/prisma.service.js';

/** Everything a store test needs: the real app, signed-in staff, and short ways to publish an event and buy from it. */
export type Kit = Awaited<ReturnType<typeof openStore>>;
type Json = Record<string, any>;

const PASSWORD = process.env.SEED_USER_PASSWORD ?? 'DevPassword123!';
export const PHOTO = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);
export const BUYER = {
  name: 'Asha Rao', email: 'asha@example.com', phone: '9876543210',
  address: '12 Lake Road', city: 'Hyderabad', state: 'Telangana', postal: '500032',
};

/** A date some days from now, as the organizer types it: India time, no seconds. */
export const day = (days: number, time = '18:00') =>
  `${new Date(Date.now() + 5.5 * 3_600_000 + days * 86_400_000).toISOString().slice(0, 10)}T${time}`;
export const utc = (india: string) => new Date(`${india}:00+05:30`).toISOString();

export const ticket = (name: string, price: number, more: Json = {}, rules: Json = {}) => ({
  id: more.id ?? null,
  input: { name, description: '', price, admits: more.admits ?? 1, quantity: more.quantity ?? null },
  rules: { key: name.toLowerCase().replace(/\W/g, ''), gst: false, ...rules },
});
export const promo = (id: string, more: Json = {}) => ({
  id, kind: 'standard', name: id, unit: 'percent', off: 50, minTickets: 1, get: 1, pay: 1,
  limit: null, reveal: false, on: null, from: '', to: '', ...more,
});

export async function openStore() {
  const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
  const app: INestApplication<App> = module.createNestApplication({ rawBody: true });
  configureApp(app);
  app.useWebSocketAdapter(new WsAdapter(app));
  await app.init();
  const prisma = app.get(PrismaService);
  const made = new Set<string>();
  const people: string[] = [];

  /** Sends one request and gives back the data, having checked the status. */
  async function call(method: 'get' | 'post' | 'put' | 'patch' | 'delete', path: string, how: { as?: string; order?: string; pass?: string; body?: object; status?: number } = {}) {
    let ask = request(app.getHttpServer())[method](`/api/v1${path}`);
    if (how.as) ask = ask.set('Authorization', `Bearer ${how.as}`);
    if (how.order) ask = ask.set('x-order-token', how.order);
    if (how.pass) ask = ask.set('x-event-pass', how.pass);
    const res = await (how.body ? ask.send(how.body) : ask);
    const want = how.status ?? 0;
    if (want ? res.status !== want : res.status >= 300) {
      throw new Error(`${method} ${path} gave ${res.status}, not ${want || 'success'}: ${res.text.slice(0, 300)}`);
    }
    return (res.body?.data ?? res.body?.error ?? res.body) as any;
  }

  async function signIn(email: string, password = PASSWORD) {
    return (await call('post', '/auth/login', { body: { email, password } })).accessToken as string;
  }
  const admin = await signIn('admin@booking.local');
  const organizer = await signIn('organizer@booking.local');
  const gate = await signIn('gate@booking.local');

  /** What the event builder sends. */
  const built = (more: Json = {}): Json => ({
    id: null, liveAt: '', capacity: 50, startsAt: [day(30)], lists: [], settings: {}, tickets: [ticket('General', 50_000)],
    ...more,
    event: {
      title: `Kit ${Math.random().toString(36).slice(2, 8)}`, category: 'Kit', venue: 'Lake Hall, Mysuru', duration: '2 hours',
      description: 'Short', about: 'Long', imageAlt: 'A hall', ...more.event,
    },
  });

  async function send(payload: Json, status = 201, photo: Buffer | null = PHOTO) {
    let ask = request(app.getHttpServer()).post('/api/v1/store/manage/built').set('Authorization', `Bearer ${organizer}`).field('payload', JSON.stringify(payload));
    if (photo) ask = ask.attach('photo', photo, 'photo.png');
    const res = await ask;
    if (res.status !== status) throw new Error(`built gave ${res.status}, not ${status}: ${res.text.slice(0, 300)}`);
    if (res.body.data?.id) made.add(res.body.data.id as string);
    return (res.body.data ?? res.body.error) as any;
  }

  /** Publishes an event the way the dashboard does. */
  async function publish(more: Json = {}) {
    const payload = built(more);
    const { id, tickets } = await send(payload);
    const row = await prisma.event.findUniqueOrThrow({ where: { slug: id }, include: { slots: { orderBy: { startsAt: 'asc' } } } });
    return { id: id as string, eventId: row.id, tickets: tickets as string[], slots: row.slots.map((slot) => slot.id), payload };
  }
  type Event = Awaited<ReturnType<typeof publish>>;

  /** Holds tickets as a guest. */
  async function hold(event: Event, more: Json = {}, how: { status?: number; pass?: string } = {}) {
    const got = await call('post', '/store/orders', {
      ...how,
      body: { slotId: event.slots[0], items: [{ ticketTypeId: event.tickets[0], count: 1 }], buyer: BUYER, ...more },
    });
    // All of these come from one address, and only a few unpaid holds are allowed from one.
    await prisma.booking.updateMany({ where: { eventId: event.eventId }, data: { holdIp: null } });
    return got;
  }
  const order = (token: string) => call('get', '/store/orders/current', { order: token });
  async function buy(event: Event, more: Json = {}) {
    const held = await hold(event, more);
    if (held.total > 0) await call('post', '/store/orders/current/pay-test', { order: held.token });
    return { ...(await order(held.token)), token: held.token };
  }

  const payIdOf = (orderId: string) => `pay_ok_${orderId}`;
  const signed = (orderId: string, paymentId = payIdOf(orderId)) => ({
    razorpay_order_id: orderId, razorpay_payment_id: paymentId,
    razorpay_signature: checkoutSignature(orderId, paymentId, process.env.RAZORPAY_KEY_SECRET!),
  });
  /** A message from Razorpay. */
  async function webhook(event: string, entity: Json, status = 200) {
    const raw = JSON.stringify({ event, payload: { [event.startsWith('refund') ? 'refund' : 'payment']: { entity } } });
    const id = `kit-${Math.random()}`;
    await request(app.getHttpServer()).post('/api/v1/payments/webhooks/razorpay').set('Content-Type', 'application/json')
      .set('X-Razorpay-Signature', hmacSha256Hex(process.env.RAZORPAY_WEBHOOK_SECRET!, raw)).set('X-Razorpay-Event-Id', id).send(raw).expect(status);
  }
  const paid = (orderId: string, amount: number, paymentId = payIdOf(orderId)) =>
    webhook('payment.captured', { id: paymentId, order_id: orderId, amount, currency: 'INR', status: 'captured' });

  /** The emails queued for a booking, by type, oldest first. */
  const mails = async (bookingId: string) =>
    (await prisma.notification.findMany({ where: { payload: { path: ['bookingId'], equals: bookingId } }, orderBy: { createdAt: 'asc' } })).map((row) => row.type);

  async function close() {
    const events = { event: { slug: { in: [...made] } } };
    const ids = (await prisma.booking.findMany({ where: events, select: { id: true } })).map((row) => row.id);
    const of = { bookingId: { in: ids } };
    const payments = (await prisma.payment.findMany({ where: of, select: { id: true } })).map((row) => row.id);
    await prisma.reconciliationRecord.deleteMany({ where: { paymentId: { in: payments } } });
    await prisma.guestList.deleteMany({ where: events });
    await prisma.checkIn.deleteMany({ where: events });
    await prisma.ticket.deleteMany({ where: of });
    await prisma.refund.deleteMany({ where: of });
    await prisma.payment.deleteMany({ where: of });
    await prisma.booking.deleteMany({ where: { id: { in: ids } } });
    await prisma.ticketInventory.deleteMany({ where: { ticketType: events } });
    await prisma.ticketType.deleteMany({ where: events });
    await prisma.event.deleteMany({ where: { slug: { in: [...made] } } });
    await prisma.paymentWebhookEvent.deleteMany({ where: { providerEventId: { startsWith: 'kit-' } } });
    await prisma.organizerMember.deleteMany({ where: { user: { email: { in: people } } } });
    await prisma.user.updateMany({ where: { email: { in: people } }, data: { status: 'DEACTIVATED' } });
    await app.close();
  }

  return { app, prisma, call, signIn, admin, organizer, gate, built, send, publish, hold, order, buy, signed, webhook, paid, mails, made, people, close };
}
