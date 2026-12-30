import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { ManageFormDto } from './dto/manage.dto.js';
import { StoreService } from './store.service.js';

/** One booking row, changed the way Prisma's updateMany would. */
function cancelWhen(statusAtWrite: string) {
  const row = { id: 'b1', status: 'PAYMENT_PENDING' };
  const store = Object.create(StoreService.prototype) as StoreService;
  Object.assign(store, {
    requireGuest: () => {
      const read = { ...row };
      row.status = statusAtWrite; // what happened between the read and the write
      return Promise.resolve(read);
    },
    getGuestOrder: () => Promise.resolve({ status: row.status }),
    prisma: {
      booking: {
        updateMany: ({ where, data }: { where: { status: { in: string[] } }; data: { status: string } }) => {
          if (where.status.in.includes(row.status)) row.status = data.status;
          return Promise.resolve();
        },
      },
    },
  });
  return store.cancelGuestOrder('token');
}

describe('cancelGuestOrder', () => {
  it('cancels a booking that is still held', async () => {
    expect(await cancelWhen('PAYMENT_PENDING')).toEqual({ status: 'CANCELLED' });
  });

  it('keeps a booking whose payment was confirmed at the same moment', async () => {
    expect(await cancelWhen('CONFIRMED')).toEqual({ status: 'CONFIRMED' });
  });
});

const question = { id: 'q1', text: 'How many children?', kind: 'one', choices: ['None', '1'], required: true, when: 'before', to: null };
const form = (part = {}) => plainToInstance(ManageFormDto, { questions: [question], each: false, canEdit: true, minutes: 15, formNote: 'Hi', ...part });

/** Saves a form and gives back what was written to the database. */
async function saveForm(dto: ManageFormDto, status = 'PUBLISHED') {
  const wrote: { sql: string; values: unknown[] }[] = [];
  const store = Object.create(StoreService.prototype) as StoreService;
  Object.assign(store, {
    requireOrganizer: () => undefined,
    requireManagedEvent: () => Promise.resolve({ id: 'e1', status }),
    audit: () => Promise.resolve(),
    prisma: {
      $executeRaw: (sql: TemplateStringsArray, ...values: unknown[]) => {
        wrote.push({ sql: sql.join('?'), values });
        return Promise.resolve(1);
      },
      $transaction: (all: Promise<unknown>[]) => Promise.all(all),
    },
  });
  await store.saveForm({} as never, 'joy', dto);
  return wrote;
}

describe('saveForm', () => {
  it('adds the form to the settings and sends nothing else', async () => {
    const [event] = await saveForm(form());
    expect(event.sql).toContain('settings = settings ||');
    expect(JSON.parse(event.values[0] as string)).toEqual({ questions: [question], each: false, canEdit: true, minutes: 15, formNote: 'Hi' });
  });

  it('refuses a cancelled event', async () => {
    await expect(saveForm(form(), 'CANCELLED')).rejects.toThrow('cancelled');
  });

  it('refuses questions nobody could answer', async () => {
    await expect(saveForm(form({ questions: [{ ...question, choices: ['Only'] }] }))).rejects.toThrow('two choices');
    await expect(saveForm(form({ questions: [question, question] }))).rejects.toThrow('twice');
  });

  it('checks what is sent', async () => {
    expect(await validate(form())).toEqual([]);
    expect(await validate(form({ questions: [{ ...question, kind: 'script' }] }))).not.toEqual([]);
    expect(await validate(form({ questions: [{ ...question, text: ' ' }] }))).not.toEqual([]);
    expect(await validate(form({ minutes: 500 }))).not.toEqual([]);
  });
});

describe('updateTicket', () => {
  const keyAfter = async (saved: string) => {
    let key = '';
    const store = Object.create(StoreService.prototype) as StoreService;
    Object.assign(store, {
      requireOrganizer: () => undefined,
      organizerIdFor: () => Promise.resolve('o1'),
      prisma: {
        ticketInventory: { findUnique: () => Promise.resolve(null) },
        ticketType: {
          findFirst: () => Promise.resolve({ id: 't1', rules: { key: saved } }),
          update: ({ data }: { data: { rules: { key: string } } }) => Promise.resolve((key = data.rules.key)),
        },
      },
    });
    await store.updateTicket({} as never, 't1', { name: 'A', price: 0, admits: 1, rules: { key: 't1' } });
    return key;
  };

  it('keeps the key that questions and discounts point at', async () => {
    expect(await keyAfter('built')).toBe('built');
    expect(await keyAfter('')).toBe('t1');
  });
});

describe('listBookings', () => {
  it('sends everything the guest typed', async () => {
    const row = {
      id: 'b1', code: 'TVR1', status: 'CONFIRMED', items: [], tickets: [], payments: [], extras: [], feeMinor: 0, totalMinor: 0, event: { slug: 'joy', title: 'Joy', startsAt: new Date(0) },
      buyerName: 'Asha', buyerAddress: '12 Lake Road', buyerCity: 'Hyderabad', buyerState: 'Telangana', buyerPostal: null,
      answers: [{ id: 'q1', n: 0, question: 'How many children?', value: '2' }],
    };
    const store = Object.create(StoreService.prototype) as StoreService;
    Object.assign(store, {
      requireOrganizer: () => undefined,
      requireManagedEvent: () => Promise.resolve({ id: 'e1' }),
      prisma: { booking: { findMany: () => Promise.resolve([row]) }, $queryRaw: () => Promise.resolve([{ id: 'b1', unsent: true }]), auditLog: { findMany: () => Promise.resolve([]) } },
    });
    const [booking] = await store.listBookings({} as never, 'joy');
    expect(booking).toMatchObject({ address: '12 Lake Road', city: 'Hyderabad', state: 'Telangana', postal: '', answers: row.answers, ticketsUnsent: true });
  });

  it('shows cancelled bookings only when asked, with who cancelled and why', async () => {
    const asked: string[] = [];
    const row = { id: 'b1', status: 'CANCELLED', items: [], tickets: [], payments: [], extras: [], answers: [], event: { slug: 'joy', title: 'Joy', startsAt: new Date(0) } };
    const store = Object.create(StoreService.prototype) as StoreService;
    Object.assign(store, {
      requireOrganizer: () => undefined,
      requireManagedEvent: () => Promise.resolve({ id: 'e1' }),
      prisma: {
        booking: { findMany: (query: { where: unknown }) => { asked.push(JSON.stringify(query.where)); return Promise.resolve([row]); } },
        $queryRaw: () => Promise.resolve([]),
        auditLog: { findMany: () => Promise.resolve([{ resourceId: 'b1', metadata: { reason: 'Double entry' }, actor: { firstName: 'Tavaro', lastName: 'Admin' } }]) },
      },
    });
    const [booking] = await store.listBookings({} as never, 'joy', '', true);
    expect(booking).toMatchObject({ status: 'cancelled', stopped: { by: 'Tavaro Admin', why: 'Double entry' } });
    await store.listBookings({} as never, 'joy');
    expect(asked.map((where) => where.includes('CANCELLED'))).toEqual([true, false]);
  });
});

describe('listAllBookings', () => {
  it("asks only for the organizer's own events and says which event each booking is for", async () => {
    const asked: unknown[] = [];
    const row = { id: 'b1', status: 'CONFIRMED', items: [], tickets: [], payments: [], extras: [], answers: [], event: { slug: 'joy', title: 'Joy', startsAt: new Date(0) } };
    const store = Object.create(StoreService.prototype) as StoreService;
    Object.assign(store, {
      organizerIdFor: () => Promise.resolve('o1'),
      requireOrganizer: () => undefined,
      prisma: { booking: { findMany: (query: { where: unknown }) => { asked.push(query.where); return Promise.resolve([row]); } }, $queryRaw: () => Promise.resolve([]), auditLog: { findMany: () => Promise.resolve([]) } },
    });
    const [booking] = await store.listAllBookings({} as never);
    expect(asked).toEqual([{ event: { organizerId: 'o1' }, status: { in: ['CONFIRMED', 'REFUND_DUE', 'REFUNDED'] } }]);
    expect(booking).toMatchObject({ id: 'b1', event: 'Joy', eventId: 'joy', ticketsUnsent: false });
  });
});

describe('customer notes', () => {
  const setup = (booking: object | null) => {
    const did: unknown[] = [];
    const store = Object.create(StoreService.prototype) as StoreService;
    Object.assign(store, {
      requireOrganizer: () => undefined,
      organizerIdFor: () => Promise.resolve('o1'),
      audit: () => Promise.resolve(),
      prisma: {
        booking: { findFirst: (q: { where: unknown }) => { did.push(q.where); return Promise.resolve(booking); } },
        customerNote: {
          upsert: (q: { create: unknown }) => { did.push(q.create); return Promise.resolve(); },
          deleteMany: (q: { where: unknown }) => { did.push({ gone: q.where }); return Promise.resolve(); },
        },
      },
    });
    return { did, save: (note: string) => store.saveCustomerNote({} as never, '01a2a91a-bc53-7799-b8fa-99b4651118cf', note) };
  };
  const id = '01a2a91a-bc53-7799-b8fa-99b4651118cf';

  it("is kept under the customer's email, for a booking of the organizer's own", async () => {
    const { did, save } = setup({ id, buyerEmail: 'Asha@X.in', buyerPhone: '1' });
    await save('  Likes aisle seats ');
    expect(did).toEqual([{ id, event: { organizerId: 'o1' } }, { organizerId: 'o1', customer: 'asha@x.in', note: 'Likes aisle seats' }]);
  });

  it('falls back to the phone, then the booking', async () => {
    const phone = setup({ id, buyerEmail: '', buyerPhone: '98765' });
    await phone.save('a');
    const none = setup({ id, buyerEmail: null, buyerPhone: null });
    await none.save('a');
    expect([phone.did[1], none.did[1]]).toMatchObject([{ customer: '98765' }, { customer: id }]);
  });

  it('is removed when emptied, and refused for a booking of someone else', async () => {
    const { did, save } = setup({ id, buyerEmail: 'a@x.in', buyerPhone: '' });
    await save('  ');
    expect(did[1]).toEqual({ gone: { organizerId: 'o1', customer: 'a@x.in' } });
    await expect(setup(null).save('a')).rejects.toThrow('Customer not found');
  });
});
