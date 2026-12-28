import { PaymentsService } from '../payments/payments.service.js';
import { StoreService } from './store.service.js';

/** A database where every record belongs to organizer o2. Anything that isn't a lookup fails the test. */
function someoneElses(status = 'CONFIRMED') {
  const owner = (where: { event?: { organizerId?: unknown } }) => where.event?.organizerId;
  const row = { id: 'x1', status, totalMinor: 100, eventId: 'e2', event: { status: 'PUBLISHED', organizerId: 'o2' }, rules: {} };
  const table = () => ({
    findUnique: () => Promise.resolve(row), // finds it without asking whose it is
    findFirst: ({ where }: { where: { event?: { organizerId?: unknown } } }) => Promise.resolve(JSON.stringify(owner(where) ?? 'o2').includes('o2') ? row : null),
    count: () => Promise.resolve(0),
    update: changed, updateMany: changed, delete: changed, deleteMany: changed,
  });
  const changed = vi.fn(() => Promise.resolve({ count: 1 }));
  const prisma: Record<string, unknown> = { booking: table(), eventSlot: table(), ticketType: table(), ticketInventory: table(), bookingItem: table(), ticket: table() };
  prisma.$transaction = (work: unknown) => (typeof work === 'function' ? (work as (tx: unknown) => unknown)(prisma) : Promise.all(work as Promise<unknown>[]));
  const store = Object.create(StoreService.prototype) as StoreService;
  Object.assign(store, { requireOrganizer: () => undefined, requirePower: () => Promise.resolve(), organizerIdFor: () => Promise.resolve('o1'), slotUsage: () => Promise.resolve({ peoplePaid: 0, peopleHeld: 0 }), audit: () => Promise.resolve(), prisma });
  return { store, prisma, changed };
}
const me = { roles: ['ORGANIZER'], organizerIds: ['o1'] } as never;

describe("another organizer's records", () => {
  it.each([
    ['cancelling a booking', (s: StoreService) => s.cancelPaidBooking(me, 'x1')],
    ['marking a booking refunded', (s: StoreService) => s.markRefunded(me, 'x1'), 'REFUND_DUE'],
    ['refunding a booking', (s: StoreService) => s.refundBooking(me, 'x1'), 'REFUND_DUE'],
    ['changing the places on a date', (s: StoreService) => s.setCapacity(me, 'x1', 10)],
    ['deleting a date', (s: StoreService) => s.deleteSlot(me, 'x1')],
    ['changing a ticket type', (s: StoreService) => s.updateTicket(me, 'x1', { name: 'A', price: 0, admits: 1 })],
    ['deleting a ticket type', (s: StoreService) => s.deleteTicket(me, 'x1')],
  ])('refuses %s', async (_, act, status?: string) => {
    const { store, changed } = someoneElses(status);
    await expect(act(store)).rejects.toMatchObject({ status: 404 });
    expect(changed).not.toHaveBeenCalled();
  });

  const refund = (user: object) => {
    const refundLoadedBooking = vi.fn(() => Promise.resolve('sent'));
    const payments = Object.create(PaymentsService.prototype) as PaymentsService;
    Object.assign(payments, { prisma: someoneElses().prisma, refundLoadedBooking });
    return { run: () => payments.refundBooking(user as never, 'x1', {}), refundLoadedBooking };
  };

  it('refuses a refund', async () => {
    const { run, refundLoadedBooking } = refund(me);
    await expect(run()).rejects.toMatchObject({ status: 404 });
    expect(refundLoadedBooking).not.toHaveBeenCalled();
  });

  it('still lets the organizer and an admin refund', async () => {
    expect(await refund({ roles: ['ORGANIZER'], organizerIds: ['o2'] }).run()).toBe('sent');
    expect(await refund({ roles: ['ADMIN'], organizerIds: [] }).run()).toBe('sent');
  });
});
