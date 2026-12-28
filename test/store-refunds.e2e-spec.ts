import { BookingsService } from '../src/bookings/bookings.service.js';
import { NotificationsService } from '../src/notifications/notifications.service.js';
import { PAYMENT_GATEWAY, type PaymentGateway } from '../src/payments/payment-gateway.js';
import { PaymentsService } from '../src/payments/payments.service.js';
import { openStore, ticket, type Kit } from './store-kit.js';

describe('Payments that go wrong, and refunds (e2e)', () => {
  let kit: Kit;
  beforeAll(async () => { kit = await openStore(); });
  afterEach(() => vi.restoreAllMocks());
  afterAll(() => kit?.close());
  const cancelEvent = (id: string) => kit.call('post', `/store/manage/events/${id}/cancel`, { as: kit.organizer });
  const refunds = (id: string) => kit.prisma.refund.findMany({ where: { bookingId: id } });

  it('cancels an event: tickets stop, paid guests are owed money, free ones are told', async () => {
    const event = await kit.publish({ tickets: [ticket('Paid', 50_000), ticket('Free', 0)] });
    const paid = await kit.buy(event);
    const free = await kit.buy(event, { items: [{ ticketTypeId: event.tickets[1], count: 1 }] });
    await cancelEvent(event.id);
    expect(await kit.order(paid.token)).toMatchObject({ status: 'refund_due', event: { cancelled: true } });
    expect((await kit.order(free.token)).status).toBe('cancelled');
    for (const { id } of [paid, free]) expect(await kit.mails(id)).toContain('booking.cancelled');
    await kit.hold(event, {}, { status: 400 });
    await kit.call('get', `/store/events/${event.id}`, { status: 404 });
  });

  it('refunds a guest whose payment lands after the event was cancelled, and gives no ticket', async () => {
    const event = await kit.publish();
    const held = await kit.hold(event);
    const { id, checkout } = await kit.order(held.token);
    await cancelEvent(event.id);
    expect((await kit.order(held.token)).status).toBe('cancelled');
    await kit.call('post', '/store/orders/current/pay', { order: held.token, status: 400 });
    await kit.paid(checkout.orderId, 50_000);
    expect(await kit.order(held.token)).toMatchObject({ status: 'refunded', tickets: [] });
    expect(await refunds(id)).toMatchObject([{ status: 'PROCESSED', amountMinor: 50_000 }]);
    expect(await kit.mails(id)).not.toContain('tickets.delivered');
  });

  it('refuses the booking even where only the event says it is cancelled', async () => {
    const event = await kit.publish();
    const held = await kit.hold(event);
    const { id, checkout } = await kit.order(held.token);
    await kit.prisma.event.update({ where: { id: event.eventId }, data: { status: 'CANCELLED' } }); // as the admin site does
    await kit.paid(checkout.orderId, 50_000);
    expect(await kit.order(held.token)).toMatchObject({ status: 'refunded', tickets: [] });
    expect(await refunds(id)).toHaveLength(1);
  });

  it('leaves nobody with a ticket when paying and cancelling happen together', async () => {
    const event = await kit.publish();
    const held = await Promise.all(Array.from({ length: 6 }, () => kit.hold(event)));
    const orders = await Promise.all(held.map((x) => kit.order(x.token)));
    await Promise.all([...orders.map((x) => kit.paid(x.checkout.orderId, 50_000)), cancelEvent(event.id)]);
    for (const { token } of held) expect(['refund_due', 'refunded']).toContain((await kit.order(token)).status);
    expect(await kit.prisma.ticket.count({ where: { eventId: event.eventId, status: 'VALID' } })).toBe(0);
  });

  it('calls it refunded only once Razorpay has sent the money', async () => {
    const event = await kit.publish({ capacity: 1 });
    const late = await kit.hold(event);
    const { id, checkout } = await kit.order(late.token);
    await kit.prisma.booking.update({ where: { id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    await kit.app.get(BookingsService).expireDue();
    await kit.buy(event); // the last place goes to someone else
    vi.spyOn(kit.app.get<PaymentGateway>(PAYMENT_GATEWAY), 'refundPayment').mockResolvedValue({ id: `rfnd_${id}`, paymentId: `pay_ok_${checkout.orderId}`, amountMinor: 50_000, status: 'pending' });
    await kit.paid(checkout.orderId, 50_000);
    expect((await kit.order(late.token)).status).toBe('refund_due');
    // The team sees when the money came in, and that it is on its way back without them.
    const row = async () => (await kit.call('get', `/store/manage/events/${event.id}/bookings`, { as: kit.organizer })).find((x: any) => x.id === id);
    const due = async () => (await kit.call('get', '/store/manage/events', { as: kit.organizer })).find((x: any) => x.id === event.id).refundsDue;
    expect(await row()).toMatchObject({ status: 'refund_due', refunding: true });
    expect(Date.now() - Date.parse((await row()).paidAt)).toBeLessThan(60_000);
    expect(await due()).toBe(0);
    await kit.prisma.refund.updateMany({ where: { bookingId: id }, data: { status: 'FAILED' } });
    expect((await row()).refunding).toBe(false); // Razorpay gave up, so the team has to send it
    expect(await due()).toBe(1);
    await kit.prisma.refund.updateMany({ where: { bookingId: id }, data: { status: 'PROCESSING' } });
    await kit.webhook('refund.processed', { id: `rfnd_${id}`, payment_id: `pay_ok_${checkout.orderId}`, amount: 50_000 });
    expect((await kit.order(late.token)).status).toBe('refunded');
    expect((await kit.mails(id)).filter((x) => x === 'refund.updated')).toHaveLength(1);
  });

  /** Razorpay's messages about a refund get here before its answer to our own request does. */
  const messageFirst = (rid: string, pay: string, events: string[], notes: boolean, answer: 'pending' | 'processed') =>
    vi.spyOn(kit.app.get<PaymentGateway>(PAYMENT_GATEWAY), 'refundPayment').mockImplementation(async ({ refundId, amountMinor }) => {
      for (const event of events) await kit.webhook(event, { id: rid, payment_id: pay, amount: amountMinor, notes: notes ? { refundId } : [] });
      return { id: rid, paymentId: pay, amountMinor, status: answer };
    });

  it.each([
    ['created', ['refund.created'], 'processed', true],
    ['processed', ['refund.created', 'refund.processed'], 'pending', true],
    ['processed, both at the end', ['refund.processed'], 'processed', true],
    ['created, without our id', ['refund.created'], 'processed', false],
    ['processed, without our id', ['refund.processed'], 'pending', false],
  ] as const)('keeps one refund when Razorpay says it is %s first', async (_, events, answer, notes) => {
    const order = await kit.buy(await kit.publish());
    const { providerPaymentId } = await kit.prisma.payment.findFirstOrThrow({ where: { bookingId: order.id } });
    messageFirst(`rfnd_${order.id}`, providerPaymentId!, [...events], notes, answer);
    const sent = await kit.call('post', `/admin/bookings/${order.id}/refunds`, { as: kit.admin, body: { reason: 'asked' } });
    expect(sent).toMatchObject({ status: 'PROCESSED', reason: 'asked', providerRefundId: `rfnd_${order.id}` });
    expect(await refunds(order.id)).toHaveLength(1);
    expect((await kit.order(order.token)).status).toBe('refunded');
    expect(await kit.prisma.reconciliationRecord.count({ where: { refundId: sent.id } })).toBe(1);
    expect((await kit.mails(order.id)).filter((x) => x === 'refund.updated')).toHaveLength(1);
  });

  it('knows its own refund when Razorpay never answered the request', async () => {
    const order = await kit.buy(await kit.publish());
    const pay = `pay_ok_${order.checkout.orderId}`;
    let ours = '';
    vi.spyOn(kit.app.get<PaymentGateway>(PAYMENT_GATEWAY), 'refundPayment').mockImplementation(({ refundId }) => { ours = refundId; return Promise.reject(new Error('timed out')); });
    await kit.call('post', `/admin/bookings/${order.id}/refunds`, { as: kit.admin, body: {}, status: 500 });
    await kit.webhook('refund.processed', { id: `rfnd_${order.id}`, payment_id: pay, amount: 50_000, notes: { refundId: ours } });
    expect(await refunds(order.id)).toMatchObject([{ id: ours, status: 'PROCESSED' }]);
    expect((await kit.order(order.token)).status).toBe('refunded');
  });

  it.each([
    ['refuses', () => Promise.reject(new Error('redis is down'))],
    ['does not answer', () => new Promise(() => undefined)],
  ])('still sends the tickets when Redis %s as the guest pays', async (_, down) => {
    const held = await kit.hold(await kit.publish());
    const { id, checkout } = await kit.order(held.token);
    const notifications = kit.app.get(NotificationsService);
    const add = vi.spyOn((notifications as unknown as { queue: { add: () => Promise<unknown> } }).queue, 'add').mockImplementation(down);
    await kit.paid(checkout.orderId, 50_000);
    expect((await kit.order(held.token)).status).toBe('paid');
    const statuses = async () => (await kit.prisma.notification.findMany({ where: { payload: { path: ['bookingId'], equals: id } } })).map((row) => row.status);
    expect(await statuses()).toEqual(['PENDING', 'PENDING', 'PENDING']);
    add.mockRestore(); // Redis is back

    const later = async (ms: number) => {
      await kit.prisma.notification.updateMany({ where: { payload: { path: ['bookingId'], equals: id } }, data: { createdAt: new Date(Date.now() - ms) } });
      await notifications.requeueLost();
      await new Promise((r) => setTimeout(r, 300));
    };
    await later(0); // it may still be on its way
    expect(await statuses()).toEqual(['PENDING', 'PENDING', 'PENDING']);
    await later(2 * 86_400_000); // too old to surprise anyone with
    expect(await statuses()).toEqual(['PENDING', 'PENDING', 'PENDING']);
    await later(2 * 60_000);
    expect(await statuses()).toEqual(['SENT', 'SENT', 'SENT']);
  });

  it('does not send the "payment failed" email early when it was lost and found', async () => {
    const held = await kit.hold(await kit.publish());
    const { id, checkout } = await kit.order(held.token);
    const notifications = kit.app.get(NotificationsService);
    const { queue } = notifications as unknown as { queue: { add: (...x: unknown[]) => Promise<unknown> } };
    vi.spyOn(queue, 'add').mockRejectedValueOnce(new Error('redis is down'));
    await kit.webhook('payment.failed', { id: `pay_no_${id}`, order_id: checkout.orderId, error_description: 'Declined' });
    const row = await kit.prisma.notification.findFirstOrThrow({ where: { type: 'payment.failed', payload: { path: ['bookingId'], equals: id } } });
    await kit.prisma.notification.update({ where: { id: row.id }, data: { createdAt: new Date(Date.now() - 2 * 60_000) } });
    const add = vi.spyOn(queue, 'add');
    await notifications.requeueLost();
    const [, , options] = add.mock.calls.find(([, job]) => (job as { notificationId: string }).notificationId === row.id)!;
    expect((options as { delay: number }).delay).toBeGreaterThan(4 * 60_000);
  });

  it('leaves the refund of a cancelled booking to the team', async () => {
    const event = await kit.publish();
    const order = await kit.buy(event);
    await kit.call('post', `/store/manage/bookings/${order.id}/cancel`, { as: kit.organizer });
    const is = async (refunding: boolean) => expect(await kit.call('get', `/store/manage/events/${event.id}/bookings`, { as: kit.organizer })).toMatchObject([{ status: 'refund_due', refunding }]);
    const razorpay = (what: string, id: string, amount = 50_000) => kit.webhook(`refund.${what}`, { id: `${id}_${order.id}`, payment_id: `pay_ok_${order.checkout.orderId}`, amount });
    await is(false);
    await razorpay('created', 'part', 10_000);
    await is(false); // the rest is still owed
    await razorpay('created', 'whole');
    await is(true);
    await razorpay('failed', 'whole');
    await is(false);
  });

  it('keeps a booking due for the rest after part of it was returned', async () => {
    const order = await kit.buy(await kit.publish());
    await kit.call('post', `/store/manage/bookings/${order.id}/cancel`, { as: kit.organizer });
    const send = (n: number, amount: number) => kit.webhook('refund.processed', { id: `rfnd_${n}_${order.id}`, payment_id: `pay_ok_${order.checkout.orderId}`, amount });
    await send(1, 20_000);
    expect((await kit.order(order.token)).status).toBe('refund_due');
    await send(2, 30_000);
    expect((await kit.order(order.token)).status).toBe('refunded');
  });

  it('opens one payment however many times the link is opened at once', async () => {
    const event = await kit.publish();
    const [ga] = event.tickets;
    const { payUrl } = await kit.call('post', `/store/manage/events/${event.id}/guest-lists`, {
      as: kit.organizer,
      body: { do: 'paid', contactName: 'Ravi', contactPhone: '9876543210', contactEmail: 'ravi@example.com', slotId: event.slots[0], payMinutes: 60, items: [{ ticketTypeId: ga, quantity: 1, unitPriceMinor: 50_000 }] },
    });
    const token = payUrl.split('/').at(-1);
    const gateway = kit.app.get<PaymentGateway>(PAYMENT_GATEWAY);
    const open = gateway.createOrder.bind(gateway);
    vi.spyOn(gateway, 'createOrder').mockImplementation(async (x) => { await new Promise((r) => setTimeout(r, 300)); return open(x); });
    const seen = await Promise.all([1, 2, 3].map(() => kit.order(token)));
    expect(new Set(seen.map((x) => x.checkout.orderId)).size).toBe(1);
    expect(await kit.prisma.payment.count({ where: { bookingId: seen[0].id } })).toBe(1);
  });

  it('returns the second payment when a booking is paid twice, and keeps the first', async () => {
    const event = await kit.publish();
    const held = await kit.hold(event);
    const first = await kit.order(held.token);
    // The bank refused it, so the guest opened a new payment. Then the first one went through after all.
    await kit.webhook('payment.failed', { id: `pay_no_${first.id}`, order_id: first.checkout.orderId, error_description: 'Declined' });
    const again = await kit.call('post', '/store/orders/current/pay', { order: held.token });
    expect(again.providerOrderId).not.toBe(first.checkout.orderId);
    await kit.paid(again.providerOrderId, 50_000);
    await kit.paid(first.checkout.orderId, 50_000);
    await kit.paid(again.providerOrderId, 50_000); // Razorpay repeats itself
    expect(await kit.order(held.token)).toMatchObject({ status: 'paid', tickets: [{ position: 1 }] });
    const back = await kit.prisma.refund.findMany({ where: { bookingId: first.id }, include: { payment: true } });
    expect(back.map((x) => x.payment.providerOrderId)).toEqual([first.checkout.orderId]);
    // The one that stands can still be refunded later, and then the booking is over.
    await kit.app.get(PaymentsService).refundBookingAsAdmin(first.id, { reason: 'asked' });
    expect((await kit.order(held.token)).status).toBe('refunded');
  });

  it('waits before saying a payment failed, in case the next try works', async () => {
    const held = await kit.hold(await kit.publish());
    const { id, checkout } = await kit.order(held.token);
    await kit.webhook('payment.failed', { id: `pay_no_${id}`, order_id: checkout.orderId, error_description: 'Declined' });
    const { status } = await kit.prisma.notification.findFirstOrThrow({ where: { type: 'payment.failed', payload: { path: ['bookingId'], equals: id } } });
    expect(status).toBe('PENDING');
    await kit.paid(checkout.orderId, 50_000);
    expect((await kit.order(held.token)).status).toBe('paid');
  });

  it('does not lose a refund that is due when an old try is reported as failed', async () => {
    const order = await kit.buy(await kit.publish());
    await kit.call('post', `/store/manage/bookings/${order.id}/cancel`, { as: kit.organizer });
    await kit.app.get(BookingsService).markPaymentFailed(order.id);
    expect((await kit.order(order.token)).status).toBe('refund_due');
  });

  const send = (id: string, status = 200) => kit.call('post', `/store/manage/bookings/${id}/refund`, { as: kit.organizer, status });
  const cancelBooking = (id: string) => kit.call('post', `/store/manage/bookings/${id}/cancel`, { as: kit.organizer });
  const gateway = () => kit.app.get<PaymentGateway>(PAYMENT_GATEWAY);
  const payments = () => kit.app.get(PaymentsService);
  /** As if everything about this booking's money happened some minutes ago. */
  const age = async (id: string, minutes: number) => {
    await kit.prisma.$executeRaw`UPDATE refunds SET created_at = now() - ${minutes}::int * interval '1 minute', updated_at = now() - ${minutes}::int * interval '1 minute' WHERE booking_id = ${id}::uuid`;
    await kit.prisma.$executeRaw`UPDATE payments SET created_at = now() - ${minutes}::int * interval '1 minute', updated_at = now() - ${minutes}::int * interval '1 minute' WHERE booking_id = ${id}::uuid`;
  };

  it('sends the money of a cancelled booking back when the team asks, once', async () => {
    const event = await kit.publish();
    const order = await kit.buy(event);
    await send(order.id, 404); // not cancelled, so nothing is owed
    await cancelBooking(order.id);
    const refund = vi.spyOn(gateway(), 'refundPayment');
    expect(await send(order.id)).toEqual({ status: 'PROCESSED' });
    expect((await kit.order(order.token)).status).toBe('refunded');
    expect(await kit.mails(order.id)).toContain('refund.updated');
    await send(order.id, 404);
    expect(refund).toHaveBeenCalledTimes(1);
    expect(refund.mock.calls[0][0].amountMinor).toBe(50_000);
  });

  it('sends only what is still owed after a part was refunded', async () => {
    const order = await kit.buy(await kit.publish());
    await kit.call('post', `/admin/bookings/${order.id}/refunds`, { as: kit.admin, body: { amountMinor: 20_000 } });
    await cancelBooking(order.id);
    await send(order.id);
    expect((await refunds(order.id)).map((row) => row.amountMinor).sort()).toEqual([20_000, 30_000]);
    expect((await kit.order(order.token)).status).toBe('refunded');
  });

  it('refunds everyone of a cancelled event, a few at a time, and leaves out who paid the team', async () => {
    const event = await kit.publish();
    const orders = [];
    for (let i = 0; i < 7; i += 1) orders.push(await kit.buy(event));
    await kit.prisma.payment.updateMany({ where: { bookingId: orders[6].id }, data: { provider: 'OFFLINE' } });
    await cancelEvent(event.id);
    const all = () => kit.call('post', `/store/manage/events/${event.id}/refunds`, { as: kit.organizer });
    const refused = vi.spyOn(gateway(), 'refundPayment').mockRejectedValueOnce(new Error('not enough balance'));
    expect(await all()).toEqual({ sent: 4, failed: 1, left: 2 });
    refused.mockRestore();
    expect(await all()).toMatchObject({ sent: 1, failed: 1, left: 1 }); // the refused one may still be on its way
    await age(orders[0].id, 2); await Promise.all(orders.slice(0, 6).map(({ id }) => age(id, 2)));
    expect(await all()).toEqual({ sent: 1, failed: 0, left: 0 });
    for (const { id } of orders.slice(0, 6)) expect(await refunds(id)).toMatchObject([{ status: 'PROCESSED' }]);
    expect((await kit.order(orders[6].token)).status).toBe('refund_due');
    await send(orders[6].id, 400);
  });

  it('never sends a part twice when Razorpay did not answer', async () => {
    const order = await kit.buy(await kit.publish());
    const part = (amountMinor: number, status?: number) => kit.call('post', `/admin/bookings/${order.id}/refunds`, { as: kit.admin, body: { amountMinor }, status });
    const refund = vi.spyOn(gateway(), 'refundPayment').mockRejectedValue(new Error('timed out'));
    await part(10_000, 500);
    await part(10_000, 409); // it may still be on its way
    await age(order.id, 2);
    await part(15_000, 409); // the first one has to be finished
    const [{ id }] = await refunds(order.id);
    const find = vi.spyOn(gateway(), 'findRefund').mockResolvedValue({ id: `rfnd_${id}`, paymentId: `pay_ok_${order.checkout.orderId}`, amountMinor: 10_000, status: 'processed' });
    await part(10_000);
    expect(find).toHaveBeenCalledWith(`pay_ok_${order.checkout.orderId}`, id);
    expect(refund).toHaveBeenCalledTimes(1);
    expect(await refunds(order.id)).toMatchObject([{ id, status: 'PROCESSED', amountMinor: 10_000 }]);
    expect((await kit.order(order.token)).status).toBe('paid');
  });

  it('does not call a payment failed that was partly refunded', async () => {
    const order = await kit.buy(await kit.publish());
    await kit.call('post', `/admin/bookings/${order.id}/refunds`, { as: kit.admin, body: { amountMinor: 10_000 } });
    await kit.webhook('payment.failed', { id: `pay_late_${order.id}`, order_id: order.checkout.orderId });
    expect(await kit.prisma.payment.findFirstOrThrow({ where: { bookingId: order.id } })).toMatchObject({ status: 'PARTIALLY_REFUNDED', providerPaymentId: `pay_ok_${order.checkout.orderId}` });
  });

  it('finds a payment whose message from Razorpay never came', async () => {
    const event = await kit.publish();
    const held = await kit.hold(event);
    const { id, checkout } = await kit.order(held.token);
    const find = vi.spyOn(gateway(), 'findCaptured').mockImplementation((orderId) =>
      Promise.resolve(orderId === checkout.orderId ? { id: `pay_ok_${orderId}`, orderId, amountMinor: 50_000, currency: 'INR', status: 'captured' } : undefined));
    await payments().findMissedPayments();
    expect(find).not.toHaveBeenCalledWith(checkout.orderId); // too soon to worry
    await age(id, 12);
    await payments().findMissedPayments();
    expect((await kit.order(held.token)).status).toBe('paid');
    expect(await kit.mails(id)).toContain('tickets.delivered');
  });

  it('writes it down, once, when the money is not what the booking costs', async () => {
    const held = await kit.hold(await kit.publish());
    const { id, checkout } = await kit.order(held.token);
    await kit.paid(checkout.orderId, 40_000);
    await kit.paid(checkout.orderId, 40_000);
    const payment = await kit.prisma.payment.findFirstOrThrow({ where: { bookingId: id } });
    expect(await kit.prisma.auditLog.findMany({ where: { action: 'payment.mismatch', resourceId: payment.id } })).toMatchObject([{ metadata: { expectedMinor: 50_000, amountMinor: 40_000 } }]);
    expect((await kit.order(held.token)).status).toBe('pending');
  });

  it('refuses to cancel an event that is over', async () => {
    const event = await kit.publish();
    const order = await kit.buy(event);
    const move = (days: number) => kit.prisma.eventSlot.updateMany({ where: { eventId: event.eventId }, data: { startsAt: new Date(Date.now() + days * 86_400_000) } });
    await move(-2);
    await kit.call('post', `/store/manage/events/${event.id}/cancel`, { as: kit.organizer, status: 400 });
    await kit.call('post', `/admin/events/${event.eventId}/cancel`, { as: kit.admin, status: 400 });
    expect((await kit.order(order.token)).status).toBe('paid');
    await move(-0.2); // called off on the night itself
    await cancelEvent(event.id);
    expect((await kit.order(order.token)).status).toBe('refund_due');
  });

  it('cancels from the admin side as the team does: free ones end, holds end, everyone is told', async () => {
    const event = await kit.publish({ tickets: [ticket('Paid', 50_000), ticket('Free', 0)] });
    const paid = await kit.buy(event);
    const free = await kit.buy(event, { items: [{ ticketTypeId: event.tickets[1], count: 1 }] });
    const held = await kit.hold(event);
    await kit.call('post', `/admin/events/${event.eventId}/cancel`, { as: kit.admin });
    const status = async (x: { token: string }) => (await kit.order(x.token)).status;
    expect([await status(paid), await status(free), await status(held)]).toEqual(['refund_due', 'cancelled', 'cancelled']);
    for (const { id } of [paid, free]) expect(await kit.mails(id)).toContain('booking.cancelled');
  });
});
