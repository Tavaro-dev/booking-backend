import { PaymentsService } from './payments.service.js';
import { hmacSha256Hex } from './razorpay.signatures.js';

const SECRET = 'webhook-secret';
const body = Buffer.from(JSON.stringify({ event: 'payment.captured', payload: { payment: { entity: { id: 'pay_1', order_id: 'order_1', amount: 100, currency: 'INR' } } } }));

/** One payment and Razorpay's stored messages. Confirming the booking fails for the first `failures` times. */
function server(failures: number) {
  const events = new Map<string, { processedAt: Date | null }>();
  const payment = { id: 'p1', bookingId: 'b1', amountMinor: 100, currency: 'INR', status: 'CREATED' };
  const confirmPaid = vi.fn(() => (confirmPaid.mock.calls.length <= failures ? Promise.reject(new Error('lost the database')) : Promise.resolve('confirmed')));
  const service = Object.create(PaymentsService.prototype) as PaymentsService;
  Object.assign(service, {
    config: { getOrThrow: () => SECRET },
    bookings: { confirmPaid },
    notifications: { enqueueBooking: () => Promise.resolve() },
    prisma: {
      booking: { findUnique: () => Promise.resolve({ id: 'b1' }) },
      auditLog: { create: () => Promise.resolve() },
      payment: {
        findUnique: () => Promise.resolve(payment),
        findUniqueOrThrow: () => Promise.resolve({ ...payment }),
        count: () => Promise.resolve(0),
        update: ({ data }: { data: object }) => Promise.resolve(Object.assign(payment, data)),
      },
      paymentWebhookEvent: {
        create: ({ data }: { data: { providerEventId: string } }) => {
          if (events.has(data.providerEventId)) return Promise.reject(Object.assign(new Error('unique'), { code: 'P2002' }));
          events.set(data.providerEventId, { processedAt: null });
          return Promise.resolve();
        },
        findUnique: ({ where }: { where: { providerEventId: string } }) => Promise.resolve(events.get(where.providerEventId) ?? null),
        update: ({ where, data }: { where: { providerEventId: string }; data: { processedAt: Date } }) => Promise.resolve(events.set(where.providerEventId, data)),
      },
    },
  });
  const send = () => service.handleWebhook({ rawBody: body, signature: hmacSha256Hex(SECRET, body.toString()), eventId: 'evt_1' });
  return { send, confirmPaid, events };
}

describe('a Razorpay message that comes twice', () => {
  it('is worked through again when the first time broke halfway', async () => {
    const { send, confirmPaid, events } = server(1);
    await expect(send()).rejects.toThrow('lost the database');
    await expect(send()).resolves.toEqual({ received: true, duplicate: false });
    expect(confirmPaid).toHaveBeenCalledTimes(2);
    expect(events.get('evt_1')?.processedAt).toBeInstanceOf(Date);
  });

  it('is left alone once it was finished', async () => {
    const { send, confirmPaid } = server(0);
    await send();
    await expect(send()).resolves.toEqual({ received: true, duplicate: true });
    expect(confirmPaid).toHaveBeenCalledTimes(1);
  });
});
