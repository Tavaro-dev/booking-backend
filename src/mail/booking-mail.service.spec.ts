import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import {
  InMemoryMailTransport,
  MailModule,
  MailTransport,
} from '@nestjs/mail';
import { PrismaService } from '../prisma/prisma.service.js';
import { encryptTicketToken } from '../tickets/ticket-token.crypto.js';
import { BookingMailService, formatMoney } from './booking-mail.service.js';

const SECRET = 'test-ticket-token-secret-value-32ch';

describe('BookingMailService', () => {
  const mailbox = new InMemoryMailTransport();
  const prisma = {
    booking: { findUnique: vi.fn() },
  };
  let mail: BookingMailService;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [
        MailModule.forRoot({
          transport: mailbox,
          from: 'Tavaro Tickets <tickets@example.com>',
        }),
      ],
      providers: [
        BookingMailService,
        { provide: PrismaService, useValue: prisma },
        {
          provide: ConfigService,
          useValue: {
            get: (key: string) =>
              key === 'CUSTOMER_SITE_URL' ? 'http://localhost:3001' : undefined,
            getOrThrow: (key: string) => {
              if (key === 'TICKET_TOKEN_SECRET') {
                return SECRET;
              }
              throw new Error(key);
            },
          },
        },
      ],
    })
      .overrideProvider(MailTransport)
      .useValue(mailbox)
      .compile();

    mail = moduleRef.get(BookingMailService);
  });

  beforeEach(() => {
    mailbox.clear();
    prisma.booking.findUnique.mockReset();
  });

  it('formats rupee amounts from paise', () => {
    expect(formatMoney(125000, 'INR')).toContain('1,250');
  });

  it('sends a payment success email', async () => {
    prisma.booking.findUnique.mockResolvedValue(sampleBooking());

    await mail.deliver({
      id: 'note-success',
      type: 'payment.captured',
      payload: { bookingId: 'booking-1', paymentId: 'pay-1', to: 'ada@example.com' },
      user: null,
    });

    const sent = mailbox.assertSent({ to: 'ada@example.com' });
    expect(sent.subject).toBe('Payment received for Night Market');
    expect(sent.html).toContain('₹1,250<');
    expect(sent.html).toContain('TVR123');
  });

  it('sends a payment failure email with the provider reason', async () => {
    prisma.booking.findUnique.mockResolvedValue(
      sampleBooking({
        status: 'PAYMENT_FAILED',
        payments: [
          {
            id: 'pay-1',
            amountMinor: 125000,
            currency: 'INR',
            status: 'FAILED',
            failureMessage: 'Card declined',
            paidAt: null,
          },
        ],
      }),
    );

    await mail.deliver({
      id: 'note-fail',
      type: 'payment.failed',
      payload: { bookingId: 'booking-1', paymentId: 'pay-1', to: 'ada@example.com' },
      user: null,
    });

    const sent = mailbox.assertSent({ to: 'ada@example.com' });
    expect(sent.subject).toBe('Payment failed for Night Market');
    expect(sent.html).toContain('Card declined');
  });

  it('says nothing about a failed try once the booking is paid or closed', async () => {
    for (const status of ['CONFIRMED', 'REFUND_DUE', 'REFUNDED', 'CANCELLED']) {
      prisma.booking.findUnique.mockResolvedValue(sampleBooking({ status }));
      await mail.deliver({
        id: `note-${status}`,
        type: 'payment.failed',
        payload: { bookingId: 'booking-1', paymentId: 'pay-1', to: 'ada@example.com' },
        user: null,
      });
    }
    mailbox.assertNotSent();
  });

  it('sends ticket details with an inline QR image', async () => {
    prisma.booking.findUnique.mockResolvedValue(sampleBooking());

    await mail.deliver({
      id: 'note-tickets',
      type: 'tickets.delivered',
      payload: { bookingId: 'booking-1', to: 'ada@example.com' },
      user: null,
    });

    const sent = mailbox.assertSent({ to: 'ada@example.com' });
    expect(sent.subject).toBe('Your tickets for Night Market');
    expect(sent.html).toContain('cid:ticket-1@tavaro.mail');
    expect(sent.html).toContain('GATECODE1');
    expect(sent.attachment('ticket-1.png').contentType).toBe('image/png');
    expect(sent.html).toContain('cid:logo@tavaro.mail');
    expect(sent.attachment('tavaro.png').contentType).toBe('image/png');
  });

  it('links the tickets to the booking page, and says until when an event over several days is on', async () => {
    const sample = sampleBooking();
    const token = 'guest-link-token';
    prisma.booking.findUnique.mockResolvedValue({ ...sample, tokenCiphertext: encryptTicketToken(token, SECRET), event: { ...sample.event, startsAt: new Date('2027-02-13T04:30:00Z'), duration: '3 days' } });
    await mail.deliver({ id: 'note-link', type: 'tickets.delivered', payload: { bookingId: 'booking-1', to: 'ada@example.com' }, user: null });
    const { html } = mailbox.assertSent({ to: 'ada@example.com' });
    expect(html).toContain(`http://localhost:3001/orders/${token}`);
    expect(html).toContain('until 15 February 2027');
  });

  it('asks someone on the waitlist to book a free place, and says a refund was not given', async () => {
    prisma.booking.findUnique.mockResolvedValue(sampleBooking({ totalMinor: 0 }));
    await mail.sendPayLink({ bookingId: 'booking-1', to: 'ada@example.com', name: 'Ada', url: 'http://localhost:3001/orders/x', payBy: new Date() });
    const free = mailbox.assertSent({ to: 'ada@example.com' });
    expect(free.html).toContain('Book it now');
    expect(free.html).not.toContain('₹');
    mailbox.clear();
    expect((await notice('refund.declined', 'CONFIRMED'))?.html).toContain('Your tickets still work');
    mailbox.clear();
    expect(await notice('refund.declined', 'REFUNDED')).toBeUndefined();
  });

  const notice = async (type: string, status: string, payload: object = {}, totalMinor = 125000) => {
    prisma.booking.findUnique.mockResolvedValue(sampleBooking({ status, totalMinor }));
    await mail.deliver({ id: `note-${type}`, type, payload: { bookingId: 'booking-1', to: 'ada@example.com', ...payload }, user: null });
    return mailbox.mails.at(-1);
  };

  it('says a booking or the whole event is cancelled, and what comes back', async () => {
    const one = await notice('booking.cancelled', 'REFUND_DUE', { wholeEvent: false });
    expect(one?.subject).toBe('Your booking for Night Market is cancelled');
    expect(one?.html).toContain('₹1,250<');
    expect(one?.html).toContain('no longer work');
    expect(one?.html).not.toContain('View the event');
    const free = await notice('booking.cancelled', 'CANCELLED', { wholeEvent: true }, 0);
    expect(free?.subject).toBe('Night Market is cancelled');
    expect(free?.html).not.toContain('₹');
  });

  it('says a refund was sent, and only talks about banks for online payments', async () => {
    expect((await notice('refund.updated', 'REFUNDED', { amountMinor: 125000 }))?.html).toContain('working days');
    expect((await notice('refund.updated', 'REFUNDED', { amountMinor: 125000, direct: true }))?.html).not.toContain('working days');
  });

  it('reminds with the time and place, but never for a cancelled booking', async () => {
    const sent = await notice('event.reminder', 'CONFIRMED');
    expect(sent?.subject).toBe('Reminder: Night Market');
    expect(sent?.html).toContain('Town Hall');
    mailbox.clear();
    expect(await notice('event.reminder', 'REFUND_DUE')).toBeUndefined();
  });
});

function sampleBooking(
  more: Partial<ReturnType<typeof baseBooking>> = {},
): ReturnType<typeof baseBooking> {
  return { ...baseBooking(), ...more };
}

function baseBooking() {
  return {
    id: 'booking-1',
    code: 'TVR123',
    status: 'CONFIRMED',
    currency: 'INR',
    totalMinor: 125000,
    buyerName: 'Ada',
    buyerEmail: 'ada@example.com',
    expiresAt: new Date(Date.now() + 60_000),
    user: null,
    event: {
      title: 'Night Market',
      slug: 'night-market',
      startsAt: new Date('2027-01-10T13:30:00.000Z'),
      venue: { name: 'Town Hall', city: 'Hyderabad' },
    },
    slot: null,
    items: [{ name: 'General', quantity: 1 }],
    tickets: [
      {
        position: 1,
        tokenCiphertext: encryptTicketToken('GATECODE1', SECRET),
        ticketType: { name: 'General' },
      },
    ],
    payments: [
      {
        id: 'pay-1',
        amountMinor: 125000,
        currency: 'INR',
        status: 'CAPTURED',
        failureMessage: null as string | null,
        paidAt: new Date() as Date | null,
      },
    ],
  };
}
