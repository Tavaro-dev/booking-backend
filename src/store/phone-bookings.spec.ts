import { PaymentsService } from '../payments/payments.service.js';
import { StoreService } from './store.service.js';

const id = (n: number) => `01a2a90a-bb78-71cc-a5ec-80f4a9f0d89${n}`;
const caller = { do: 'paid', id: '', contactName: 'Asha', contactPhone: '98765 43210', contactEmail: 'asha@example.com', slotId: id(1), payMinutes: 60, collect: true };
const items = [{ ticketTypeId: id(2), quantity: 2, unitPriceMinor: 50000 }, { ticketTypeId: id(3), quantity: 1, unitPriceMinor: 20000 }];
const read = (part: object) => (Object.create(StoreService.prototype) as { readListChange: (x: unknown) => Record<string, unknown> }).readListChange({ ...caller, ...part });

describe('a booking taken on the phone', () => {
  it('can have several ticket types, and needs no list', () => {
    expect(read({ items, paidBy: 'upi' })).toMatchObject({ id: '', items, collect: true, paidBy: 'upi' });
  });

  it('still understands the older form, with one ticket and no way of paying', () => {
    expect(read({ id: id(4), ticketTypeId: id(2), quantity: 2, unitPriceMinor: 50000 })).toMatchObject({ id: id(4), items: [items[0]], paidBy: null });
  });

  it('refuses a way of paying it does not know, and odd tickets', () => {
    expect(() => read({ items, paidBy: 'gold' })).toThrow('how they paid');
    expect(() => read({ items: [] })).toThrow('ticket');
    expect(() => read({ items: [items[0], items[0]] })).toThrow('twice');
    expect(() => read({ items: [{ ...items[0], quantity: 0 }] })).toThrow('how many');
    expect(() => read({ items: [{ ...items[0], unitPriceMinor: -1 }] })).toThrow('price');
  });
});

describe('how long tickets are held for a caller', () => {
  it('is 10 minutes to 2 hours', () => {
    for (const payMinutes of [10, 120]) expect(read({ items, payMinutes })).toMatchObject({ payMinutes });
    for (const payMinutes of [9, 121, 1440, 30.5, 'soon', null]) expect(() => read({ items, payMinutes })).toThrow('10 minutes to 2 hours');
  });

  it('never goes past 2 hours for an older dashboard, which sends hours', () => {
    const older = (payHours?: number) => read({ items, payMinutes: undefined, payHours });
    expect([1, 2, 24, 168].map((h) => older(h).payMinutes)).toEqual([60, 120, 120, 120]);
    expect(() => older()).toThrow('10 minutes to 2 hours');
  });
});

function payments(provider: string) {
  const create = vi.fn(() => Promise.resolve());
  const refundPayment = vi.fn();
  const service = Object.create(PaymentsService.prototype) as PaymentsService;
  Object.assign(service, {
    gateway: { refundPayment },
    bookings: { confirmPaid: () => Promise.resolve('confirmed') },
    prisma: {
      ticket: { count: () => Promise.resolve(0) },
      booking: {
        findFirst: () => Promise.resolve({ id: 'b1', status: 'RESERVED', totalMinor: 120000, currency: 'INR', expiresAt: null }),
        findUnique: () => Promise.resolve({ id: 'b1', status: 'CONFIRMED' }),
      },
      payment: {
        create,
        findFirst: ({ where }: { where: { provider?: string } }) =>
          Promise.resolve(where.provider ? null : { id: 'p1', provider, status: 'CAPTURED', providerPaymentId: 'offline_b1', refunds: [] }),
      },
      $transaction: () => Promise.resolve({ id: 'r1', status: 'PENDING', amountMinor: 120000 }),
    },
  });
  return { service, create, refundPayment };
}

describe('money the team collected', () => {
  it('is kept with how it was paid', async () => {
    const { service, create } = payments('OFFLINE');
    await service.confirmStaffPaid('b1', 'cash');
    expect(create).toHaveBeenCalledWith({ data: expect.objectContaining({ provider: 'OFFLINE', paidBy: 'cash', amountMinor: 120000 }) as unknown });
  });

  it('is never refunded through Razorpay', async () => {
    const { service, refundPayment } = payments('OFFLINE');
    await expect(service.refundBookingAsAdmin('b1', {})).rejects.toThrow('paid to you directly');
    expect(refundPayment).not.toHaveBeenCalled();
  });
});

describe('holding tickets for a phone booking', () => {
  const add = (part: object, confirmStaffPaid = vi.fn(() => Promise.resolve())) => {
    const createGuestOrder = vi.fn(() => Promise.reject(new Error('Payment provider is unavailable')));
    const updateMany = vi.fn(() => Promise.resolve({ count: 1 }));
    const sendPayLink = vi.fn((_: { payBy: Date }) => Promise.resolve());
    const tx = {
      $queryRaw: () => Promise.resolve([{ id: id(8), kind: 'paid' }]),
      guestListHold: { count: () => Promise.resolve(0), create: () => Promise.resolve({ id: id(5) }) },
      booking: { create: ({ data }: { data: object }) => Promise.resolve({ ...data, id: 'b1' }) },
    };
    const store = Object.create(StoreService.prototype) as StoreService;
    Object.assign(store, {
      requireOrganizer: () => undefined,
      requireManagedEvent: () => Promise.resolve({
        id: 'e1', status: 'PUBLISHED', settings: {},
        slots: [{ id: id(1), capacity: 100, startsAt: new Date(Date.now() + 7 * 86_400_000) }],
        ticketTypes: [{ id: id(2), name: 'Table', admits: 12, rules: {} }],
      }),
      fits: () => Promise.resolve(true),
      customerSite: () => 'https://site.test',
      audit: () => Promise.resolve(),
      mail: { sendPayLink },
      config: { get: () => undefined, getOrThrow: () => 'test-ticket-token-secret-value-32ch' },
      payments: { createGuestOrder, confirmStaffPaid },
      prisma: { $transaction: (run: (t: unknown) => unknown) => run(tx), booking: { updateMany } },
    });
    return { updateMany, sendPayLink, run: () => store.changeGuestLists({ id: 'u1' } as never, 'joy', { ...caller, id: id(8), items: [items[0]], ...part }) };
  };

  it('works while Razorpay is down, as the order opens when they follow the link', async () => {
    const { run, updateMany } = add({ collect: false });
    await expect(run()).resolves.toMatchObject({ id: id(5), payUrl: expect.stringContaining('https://site.test/orders/') as unknown });
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('asks to be paid within the minutes chosen', async () => {
    const { run, sendPayLink } = add({ collect: false, payMinutes: 10 });
    await run();
    const minutes = (sendPayLink.mock.calls[0][0].payBy.getTime() - Date.now()) / 60_000;
    expect(minutes).toBeGreaterThan(9.9);
    expect(minutes).toBeLessThanOrEqual(10);
  });

  it('lets the tickets go again when a paid one could not be saved', async () => {
    const { run, updateMany } = add({ collect: true, paidBy: 'cash' }, vi.fn(() => Promise.reject(new Error('lost the database'))));
    await expect(run()).rejects.toThrow('lost the database');
    expect(updateMany).toHaveBeenCalledExactlyOnceWith({
      where: { id: 'b1', status: { in: ['RESERVED', 'PAYMENT_PENDING', 'PAYMENT_FAILED'] } },
      data: { status: 'CANCELLED', cancelledAt: expect.any(Date) as unknown },
    });
  });
});

describe('cancelling an unpaid phone booking', () => {
  it('keeps it when it was paid at the same moment', async () => {
    const store = Object.create(StoreService.prototype) as StoreService;
    Object.assign(store, {
      requireOrganizer: () => undefined,
      requireManagedEvent: () => Promise.resolve({ id: 'e1', status: 'PUBLISHED' }),
      audit: () => Promise.resolve(),
      prisma: {
        guestListHold: { findFirst: () => Promise.resolve({ id: id(5), payToken: 't', booking: { id: 'b1', status: 'PAYMENT_PENDING', expiresAt: null, totalMinor: 100 } }) },
        booking: { updateMany: () => Promise.resolve({ count: 0 }) }, // it turned CONFIRMED in between
      },
    });
    await expect(store.changeGuestLists({} as never, 'joy', { do: 'cancel', id: id(5) })).rejects.toThrow('paid');
  });
});

describe('a phone booking that changed while the page was open', () => {
  const act = (what: string, status: string, expiresAt: Date | null = null) => {
    const store = Object.create(StoreService.prototype) as StoreService;
    Object.assign(store, {
      requireOrganizer: () => undefined,
      requireManagedEvent: () => Promise.resolve({ id: 'e1', status: 'PUBLISHED' }),
      prisma: { guestListHold: { findFirst: () => Promise.resolve({ id: id(5), payToken: 't', booking: { id: 'b1', status, expiresAt, totalMinor: 100 } }) } },
    });
    return store.changeGuestLists({} as never, 'joy', { do: what, id: id(5), paidBy: 'cash' });
  };

  it.each(['collect', 'link'])('says why it was refused: %s', async (what) => {
    await expect(act(what, 'RESERVED', new Date(Date.now() - 1000))).rejects.toThrow('The time to pay ran out');
    await expect(act(what, 'EXPIRED')).rejects.toThrow('The time to pay ran out');
    await expect(act(what, 'CANCELLED')).rejects.toThrow('This booking was cancelled');
    await expect(act(what, 'REFUNDED')).rejects.toThrow('This booking was cancelled');
  });

  it('says it is paid already, rather than sending a link or cancelling it', async () => {
    await expect(act('link', 'CONFIRMED')).rejects.toThrow('This booking is already paid');
    await expect(act('cancel', 'CONFIRMED')).rejects.toThrow('This booking is already paid');
  });
});

describe('paidListStatus', () => {
  const status = (of: string) => (Object.create(StoreService.prototype) as { paidListStatus: (b: unknown) => string }).paidListStatus({ status: of, expiresAt: null });
  it('does not ask for money again once a paid booking was cancelled', () => {
    expect(['RESERVED', 'CONFIRMED', 'EXPIRED', 'REFUND_DUE', 'REFUNDED'].map(status)).toEqual(['unpaid', 'paid', 'late', 'cancelled', 'cancelled']);
  });
});

describe('paying online as well, after the team was paid', () => {
  function twice(offline: boolean) {
    const refundPayment = vi.fn(() => Promise.resolve({ id: 'rfnd_1', paymentId: 'pay_1', amountMinor: 100, status: 'processed' }));
    const refundConfirmed = vi.fn(() => Promise.resolve());
    const refund = { id: 'r1', paymentId: 'p1', amountMinor: 100, status: 'PROCESSED' };
    const service = Object.create(PaymentsService.prototype) as PaymentsService;
    Object.assign(service, {
      gateway: { refundPayment },
      bookings: { confirmPaid: () => Promise.resolve('already_confirmed'), refundConfirmed },
      notifications: { enqueueBooking: () => Promise.resolve() },
      prisma: {
        booking: { findUnique: () => Promise.resolve({ id: 'b1' }) },
        payment: {
          findMany: () => Promise.resolve(offline ? [{ provider: 'OFFLINE', paidAt: new Date() }] : []),
          findUnique: () => Promise.resolve({ paidAt: new Date(0) }),
          findUniqueOrThrow: () => Promise.resolve({ id: 'p1', bookingId: 'b1', providerPaymentId: 'pay_1', amountMinor: 100, currency: 'INR', status: 'CAPTURED', refunds: [refund], booking: { id: 'b1', status: 'CONFIRMED' } }),
          update: () => Promise.resolve(),
        },
        refund: { findFirst: () => Promise.resolve(null), create: () => Promise.resolve(refund), update: () => Promise.resolve(), findUniqueOrThrow: () => Promise.resolve(refund) },
        reconciliationRecord: { findFirst: () => Promise.resolve(null), create: () => Promise.resolve() },
        auditLog: { create: () => Promise.resolve() },
        $transaction: (run: (tx: object) => Promise<unknown>) => run({ $queryRaw: () => Promise.resolve(), reconciliationRecord: { count: () => Promise.resolve(0), create: () => Promise.resolve() } }),
      },
    });
    const run = (service as unknown as { reconcileCapturedBooking: (b: string, p: string) => Promise<void> }).reconcileCapturedBooking('b1', 'p1');
    return { run, refundPayment, refundConfirmed };
  }

  it('sends the online money back and keeps the tickets', async () => {
    const { run, refundPayment, refundConfirmed } = twice(true);
    await run;
    expect(refundPayment).toHaveBeenCalledExactlyOnceWith({ paymentId: 'pay_1', amountMinor: 100, refundId: 'r1' });
    expect(refundConfirmed).not.toHaveBeenCalled();
  });

  it('refunds nothing when Razorpay only tells us twice about one payment', async () => {
    const { run, refundPayment } = twice(false);
    await run;
    expect(refundPayment).not.toHaveBeenCalled();
  });
});

describe('sending tickets again', () => {
  const send = (booking: object | null) => {
    const findFirst = vi.fn(() => Promise.resolve(booking));
    const resendGuestTickets = vi.fn(() => Promise.resolve());
    const store = Object.create(StoreService.prototype) as StoreService;
    Object.assign(store, { requireOrganizer: () => undefined, organizerIdFor: () => Promise.resolve('o1'), audit: () => Promise.resolve(), payments: { resendGuestTickets }, prisma: { booking: { findFirst } } });
    return { findFirst, resendGuestTickets, run: () => store.sendTickets({} as never, id(6)) };
  };

  it("works for any booking of the organizer's own", async () => {
    const { findFirst, resendGuestTickets, run } = send({ id: id(6) });
    await run();
    expect(findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: id(6), event: { organizerId: 'o1' } } }));
    expect(resendGuestTickets).toHaveBeenCalledExactlyOnceWith(id(6));
  });

  it('is refused for a booking of someone else', async () => {
    const { resendGuestTickets, run } = send(null);
    await expect(run()).rejects.toThrow('no longer exists');
    expect(resendGuestTickets).not.toHaveBeenCalled();
  });
});
