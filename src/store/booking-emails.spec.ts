import { EventReminderWorker } from '../notifications/event-reminder.worker.js';
import { StoreService } from './store.service.js';

const row = (id: string, totalMinor = 500, more = {}) => ({ id, userId: null, buyerEmail: `${id}@x.in`, totalMinor, status: 'CONFIRMED', payments: [{ provider: 'RAZORPAY' }], ...more });

function setup(booking: object, processed = 0) {
  const enqueueBooking = vi.fn<(booking: { id: string }, input: { type: string; payload: object }) => Promise<void>>(() => Promise.resolve());
  const update = vi.fn<(query: object) => Promise<void>>(() => Promise.resolve());
  const paid = vi.fn<(query: object) => Promise<void>>(() => Promise.resolve());
  const prisma: Record<string, unknown> = {
    booking: {
      findFirst: () => Promise.resolve(booking), update,
      updateManyAndReturn: ({ where }: { where: { totalMinor: unknown } }) => Promise.resolve(where.totalMinor === 0 ? [row('free', 0)] : [row('a'), row('b')]),
    },
    event: { update: () => Promise.resolve() },
    ticket: { updateMany: () => Promise.resolve() },
    payment: { updateMany: paid },
    refund: { count: () => Promise.resolve(processed) },
  };
  prisma.$transaction = (work: unknown) => (typeof work === 'function' ? (work as (tx: unknown) => unknown)(prisma) : Promise.all(work as Promise<unknown>[]));
  const store = Object.create(StoreService.prototype) as StoreService;
  Object.assign(store, { logger: { error: () => undefined }, requireOrganizer: () => undefined, organizerIdFor: () => Promise.resolve('o1'), requireManagedEvent: () => Promise.resolve({ id: 'e1' }), audit: () => Promise.resolve(), notifications: { enqueueBooking }, prisma });
  const sent = () => enqueueBooking.mock.calls.map(([b, x]) => [b.id, x.type, x.payload]);
  return { store, enqueueBooking, update, paid, sent };
}
const me = {} as never;

describe('emails when staff cancel or refund', () => {
  it('tells the customer their booking is cancelled', async () => {
    const { store, sent } = setup(row('a'));
    await store.cancelPaidBooking(me, 'a');
    expect(sent()).toEqual([['a', 'booking.cancelled', { wholeEvent: false }]]);
  });

  it('closes a booking added by mistake without a refund', async () => {
    const { store, update, paid, sent } = setup(row('a', 500, { payments: [{ provider: 'OFFLINE' }] }));
    await store.cancelPaidBooking(me, 'a', { mistake: true });
    expect(update.mock.calls[0][0]).toMatchObject({ data: { status: 'CANCELLED' } });
    expect(paid.mock.calls[0][0]).toMatchObject({ where: { provider: 'OFFLINE' }, data: { status: 'FAILED' } });
    expect(sent()).toEqual([['a', 'booking.cancelled', { wholeEvent: false, mistake: true }]]);
  });

  it('still owes the money back when it came in', async () => {
    const { store, update, paid } = setup(row('a', 500, { payments: [{ provider: 'OFFLINE' }] }));
    await store.cancelPaidBooking(me, 'a');
    expect(update.mock.calls[0][0]).toMatchObject({ data: { status: 'REFUND_DUE' } });
    expect(paid).not.toHaveBeenCalled();
  });

  it('never calls a booking paid online a mistake', async () => {
    const { store, update, sent } = setup(row('a'));
    await expect(store.cancelPaidBooking(me, 'a', { mistake: true })).rejects.toThrow('paid online');
    expect(update).not.toHaveBeenCalled();
    expect(sent()).toEqual([]);
  });

  it('tells everyone when the event is cancelled, free bookings too', async () => {
    const { store, sent } = setup({});
    await store.cancelEvent(me, 'joy');
    expect(sent()).toEqual(['a', 'b', 'free'].map((id) => [id, 'booking.cancelled', { wholeEvent: true }]));
  });

  it('still cancels when an email cannot be queued', async () => {
    const { store, enqueueBooking, update } = setup(row('a'));
    enqueueBooking.mockRejectedValue(new Error('redis is down'));
    await store.cancelPaidBooking(me, 'a');
    await store.cancelEvent(me, 'joy');
    expect(update).toHaveBeenCalled();
    expect(enqueueBooking).toHaveBeenCalledTimes(4);
  });

  it('tells the customer their refund was sent, once', async () => {
    const online = setup(row('a', 500, { status: 'REFUND_DUE' }));
    await online.store.markRefunded(me, 'a');
    expect(online.sent()).toEqual([['a', 'refund.updated', { amountMinor: 500, direct: false }]]);
    const cash = setup(row('a', 500, { status: 'REFUND_DUE', payments: [{ provider: 'OFFLINE' }] }));
    await cash.store.markRefunded(me, 'a');
    expect(cash.sent()[0][2]).toEqual({ amountMinor: 500, direct: true });
    const told = setup(row('a', 500, { status: 'REFUND_DUE' }), 1); // Razorpay already reported it
    await told.store.markRefunded(me, 'a');
    expect(told.sent()).toEqual([]);
  });
});

describe('the day-before reminder', () => {
  const hour = 3_600_000;
  const booked = (id: string, startsIn: number, confirmedAgo: number) => ({ id, userId: null, buyerEmail: `${id}@x.in`, confirmedAt: new Date(Date.now() - confirmedAgo * hour), slot: { startsAt: new Date(Date.now() + startsIn * hour) }, event: { startsAt: new Date(0) } });
  const run = async (bookings: object[], done: string[] = []) => {
    const enqueueBooking = vi.fn<(booking: { id: string }, input: object) => Promise<void>>(() => Promise.resolve());
    const findMany = vi.fn<(query: { where: object }) => Promise<object[]>>(() => Promise.resolve(bookings));
    const prisma = { booking: { findMany }, notification: { findMany: () => Promise.resolve(done.map((id) => ({ dedupeKey: `event-reminder:${id}` }))) } };
    await new EventReminderWorker(prisma as never, { enqueueBooking } as never, {} as never).enqueueDueReminders();
    return { ids: enqueueBooking.mock.calls.map(([b]) => b.id), where: findMany.mock.calls[0][0].where };
  };

  it('goes to guests without an account, for confirmed bookings only', async () => {
    const { ids, where } = await run([booked('a', 20, 72), booked('b', 20, 72)]);
    expect(ids).toEqual(['a', 'b']);
    expect(where).toMatchObject({ status: 'CONFIRMED', event: { status: 'PUBLISHED' } });
  });

  it('is sent once, and not to someone who booked in the last day', async () => {
    expect((await run([booked('a', 20, 72), booked('b', 20, 72), booked('late', 20, 1)], ['a'])).ids).toEqual(['b']);
  });
});
