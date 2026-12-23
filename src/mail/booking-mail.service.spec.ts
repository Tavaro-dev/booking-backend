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
    expect(sent.html).toContain('₹1,250.00');
    expect(sent.html).toContain('TVR123');
  });

  it('sends a payment failure email with the provider reason', async () => {
    prisma.booking.findUnique.mockResolvedValue(
      sampleBooking({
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
        failureMessage: null,
        paidAt: new Date(),
      },
    ],
  };
}
