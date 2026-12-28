import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { html, Mailer, type SafeHtml } from '@nestjs/mail';
import QRCode from 'qrcode';
import { button, facts, layout, LOGO_CID, para, ticket, type Face } from './layout.js';
import { LOGO } from './logo.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { decryptTicketToken } from '../tickets/ticket-token.crypto.js';

type NotificationMail = {
  id: string;
  type: string;
  payload: unknown;
  user: { email: string; firstName: string } | null;
};

type BookingMail = {
  id: string;
  code: string | null;
  status: string;
  currency: string;
  totalMinor: number;
  buyerName: string | null;
  buyerEmail: string | null;
  expiresAt: Date | null;
  tokenCiphertext: string | null;
  user: { email: string; firstName: string } | null;
  event: {
    title: string;
    slug: string;
    startsAt: Date;
    duration: string | null;
    venue: { name: string; city: string };
  };
  slot: { startsAt: Date } | null;
  items: { name: string; quantity: number }[];
  tickets: {
    position: number;
    tokenCiphertext: string | null;
    ticketType: { name: string };
  }[];
  payments: {
    id: string;
    amountMinor: number;
    currency: string;
    status: string;
    failureMessage: string | null;
    paidAt: Date | null;
  }[];
};

@Injectable()
export class BookingMailService {
  private readonly logger = new Logger(BookingMailService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly mailer: Mailer,
    private readonly config: ConfigService,
  ) {}

  async deliver(notification: NotificationMail): Promise<void> {
    if (notification.type === 'booking.confirmed') {
      return;
    }

    const payload = asRecord(notification.payload);
    const bookingId =
      typeof payload.bookingId === 'string' ? payload.bookingId : undefined;
    const booking = bookingId ? await this.loadBooking(bookingId) : null;
    const to =
      stringValue(payload.to) ||
      notification.user?.email ||
      booking?.buyerEmail ||
      booking?.user?.email ||
      '';
    if (!to) {
      this.logger.warn({
        notificationId: notification.id,
        type: notification.type,
        reason: 'missing_recipient',
      });
      return;
    }

    const name =
      booking?.buyerName?.trim() ||
      notification.user?.firstName ||
      booking?.user?.firstName ||
      'there';

    if (notification.type === 'payment.captured') {
      await this.sendPaymentSuccess(notification.id, to, name, booking, payload);
      return;
    }
    if (notification.type === 'payment.failed') {
      if (booking && ['CONFIRMED', 'REFUND_DUE', 'REFUNDED', 'CANCELLED'].includes(booking.status)) {
        return; // paid on a later try, or closed, while this was waiting to go
      }
      await this.sendPaymentFailure(notification.id, to, name, booking, payload);
      return;
    }
    if (notification.type === 'tickets.delivered') {
      await this.sendTickets(notification.id, to, name, booking);
      return;
    }

    if (notification.type === 'event.reminder' && booking?.status !== 'CONFIRMED') {
      return; // cancelled while the reminder was waiting to go
    }

    if (!booking) {
      throw new Error(`${notification.type} mail is missing its booking`);
    }
    if (notification.type === 'booking.cancelled') {
      await this.sendCancelled(notification.id, to, name, booking, payload.wholeEvent === true);
    } else if (notification.type === 'refund.updated') {
      await this.sendRefund(notification.id, to, name, booking, payload);
    } else if (notification.type === 'refund.declined') {
      if (booking.status === 'CONFIRMED') await this.sendRefundDeclined(notification.id, to, name, booking); // else they were refunded after all
    } else if (notification.type === 'event.reminder') {
      await this.sendReminder(notification.id, to, name, booking);
    } else {
      this.logger.warn({ notificationId: notification.id, type: notification.type, reason: 'unknown_type' });
    }
  }

  async sendAuth(input: {
    to: string;
    type: string;
    token: string;
  }): Promise<void> {
    const { subject, text, code } = authCopy(input.type);
    await this.send({
      to: input.to,
      subject,
      face: { title: subject, preview: text },
      body: html`${para(text)}${facts([[code, input.token]])}`,
    });
  }

  /** Wraps the message in the Tavaro ticket and sends it. */
  private async send(input: {
    to: string;
    subject: string;
    face: Face;
    body: SafeHtml;
    key?: string;
    attachments?: Picture[];
  }): Promise<void> {
    await this.mailer.send({
      to: input.to,
      subject: input.subject,
      html: layout(input.face, input.body),
      attachments: [
        { cid: LOGO_CID, filename: 'tavaro.png', content: LOGO, contentType: 'image/png' },
        ...(input.attachments ?? []),
      ],
      ...(input.key ? { idempotencyKey: input.key } : {}),
    });
  }

  private async sendPaymentSuccess(
    key: string,
    to: string,
    name: string,
    booking: BookingMail | null,
    payload: Record<string, unknown>,
  ): Promise<void> {
    if (!booking) {
      throw new Error('Payment success mail is missing its booking');
    }
    const amount = this.amountOf(booking, payload);
    await this.send({
      key,
      to,
      subject: `Payment received for ${booking.event.title}`,
      face: { title: 'Payment received', preview: `We have your ${amount} for ${booking.event.title}.`, event: eventOf(booking) },
      body: html`
        ${para(`Hi ${name}, thank you. Your payment went through.`)}
        ${facts([['Paid', amount], ...bookingFacts(booking)])}
        ${para('Your tickets, with their QR codes, come in a separate email.')}
      `,
    });
  }

  private async sendPaymentFailure(
    key: string,
    to: string,
    name: string,
    booking: BookingMail | null,
    payload: Record<string, unknown>,
  ): Promise<void> {
    if (!booking) {
      throw new Error('Payment failure mail is missing its booking');
    }
    const amount = this.amountOf(booking, payload);
    const reason = this.paymentFor(booking, payload)?.failureMessage?.trim();
    const held = booking.expiresAt && booking.expiresAt.getTime() > Date.now() ? booking.expiresAt : null;
    const eventUrl = this.eventUrl(booking);
    await this.send({
      key,
      to,
      subject: `Payment failed for ${booking.event.title}`,
      face: {
        title: "Your payment didn't go through",
        preview: held ? `Your tickets are held until ${formatWhen(held)}.` : 'Your tickets are not booked yet.',
        event: eventOf(booking),
      },
      body: html`
        ${para(`Hi ${name}, your payment of ${amount} failed, so your tickets aren't booked yet.`)}
        ${facts([...(reason ? [['Reason', reason] as [string, string]] : []), ['To pay', amount], ...bookingFacts(booking)])}
        ${para(
          held
            ? `We are holding your tickets until ${formatWhen(held)}. Go back to your booking page to try the payment again.`
            : 'We are no longer holding your tickets, but you can choose them again.',
        )}
        ${!held && eventUrl ? button('Choose tickets again', eventUrl) : html``}
      `,
    });
  }

  private async sendTickets(
    key: string,
    to: string,
    name: string,
    booking: BookingMail | null,
  ): Promise<void> {
    if (!booking) {
      throw new Error('Ticket mail is missing its booking');
    }
    if (booking.status !== 'CONFIRMED') {
      throw new Error('Ticket mail needs a confirmed booking');
    }
    if (booking.tickets.length === 0) {
      throw new Error('Ticket mail is waiting for issued tickets');
    }

    const secret = this.config.getOrThrow<string>('TICKET_TOKEN_SECRET');
    const attachments: Picture[] = [];
    const rows: SafeHtml[] = [];
    const total = booking.tickets.length;

    for (const { position, tokenCiphertext, ticketType } of booking.tickets) {
      const code = tokenCiphertext ? decryptTicketToken(tokenCiphertext, secret) : '';
      const cid = code ? `ticket-${position}@tavaro.mail` : '';
      if (code) {
        attachments.push({
          cid,
          filename: `ticket-${position}.png`,
          content: await QRCode.toBuffer(code, {
            errorCorrectionLevel: 'M',
            margin: 4, // the white edge scanners need
            width: 464, // drawn at half this, so it stays sharp on phones
            type: 'png',
          }),
          contentType: 'image/png',
        });
      }
      rows.push(ticket({ name: ticketType.name, count: total > 1 ? `Ticket ${position} of ${total}` : '', cid, code }));
    }

    const many = total > 1;
    const eventUrl = this.eventUrl(booking);
    const orderUrl = this.orderUrl(booking);
    await this.send({
      key,
      to,
      subject: `Your tickets for ${booking.event.title}`,
      face: {
        title: many ? 'Your tickets are ready' : 'Your ticket is ready',
        preview: `Keep this email. You need the QR ${many ? 'codes' : 'code'} at the gate.`,
        event: eventOf(booking),
      },
      body: html`
        ${para(`Hi ${name}, you're booked. ${many ? 'Each ticket has its own QR code. Show them at the gate.' : 'Show this QR code at the gate.'}`)}
        ${booking.code ? facts([['Booking', booking.code]]) : html``}
        ${rows}
        ${orderUrl ? para('Your booking page has your receipt, and anything else you can do with your booking. Keep the link private.') : html``}
        ${orderUrl ? button('See your booking', orderUrl) : eventUrl ? button('See the event', eventUrl) : html``}
      `,
      attachments,
    });
  }

  private async sendCancelled(key: string, to: string, name: string, booking: BookingMail, wholeEvent: boolean): Promise<void> {
    const { title } = booking.event;
    const amount = formatMoney(booking.totalMinor, booking.currency);
    const paid = booking.totalMinor > 0;
    await this.send({
      key,
      to,
      subject: wholeEvent ? `${title} is cancelled` : `Your booking for ${title} is cancelled`,
      face: {
        title: wholeEvent ? 'This event is cancelled' : 'Your booking is cancelled',
        preview: paid ? `Your tickets no longer work. We will return ${amount}.` : 'Your tickets no longer work.',
        event: eventOf(booking),
        off: true,
      },
      body: html`
        ${para(`Hi ${name}, ${wholeEvent ? `we're sorry, ${title} will not take place.` : `your booking for ${title} has been cancelled.`} Your tickets no longer work, so please don't bring them to the gate.`)}
        ${facts([...(paid ? [['We will return', amount] as [string, string]] : []), ...bookingFacts(booking)])}
        ${paid ? para('We will email you again when your refund is sent.') : html``}
      `,
    });
  }

  private async sendRefund(key: string, to: string, name: string, booking: BookingMail, payload: Record<string, unknown>): Promise<void> {
    const amount = formatMoney(typeof payload.amountMinor === 'number' ? payload.amountMinor : booking.totalMinor, booking.currency);
    await this.send({
      key,
      to,
      subject: `Your refund for ${booking.event.title}`,
      face: { title: 'Your refund has been sent', preview: `${amount} for ${booking.event.title}.` },
      body: html`
        ${para(`Hi ${name}, we have returned your money for ${booking.event.title}.`)}
        ${facts([['Refund', amount], ...bookingFacts(booking)])}
        ${payload.direct ? html`` : para('It can take 5 to 7 working days to reach your account.')}
      `,
    });
  }

  private async sendRefundDeclined(key: string, to: string, name: string, booking: BookingMail): Promise<void> {
    const orderUrl = this.orderUrl(booking);
    await this.send({
      key,
      to,
      subject: `About your refund for ${booking.event.title}`,
      face: { title: "We can't refund this booking", preview: 'Your tickets still work.', event: eventOf(booking) },
      body: html`
        ${para(`Hi ${name}, you asked for your money back for ${booking.event.title}. We're sorry, we can't refund this booking. Your tickets still work, so you can still come.`)}
        ${facts(bookingFacts(booking))}
        ${para('If you have a question about this, reply to this email or contact us below.')}
        ${orderUrl ? button('See your booking', orderUrl) : html``}
      `,
    });
  }

  private async sendReminder(key: string, to: string, name: string, booking: BookingMail): Promise<void> {
    const eventUrl = this.eventUrl(booking);
    await this.send({
      key,
      to,
      subject: `Reminder: ${booking.event.title}`,
      face: { title: 'See you soon', preview: `${booking.event.title} is almost here. Keep your QR codes ready.`, event: eventOf(booking) },
      body: html`
        ${para(`Hi ${name}, ${booking.event.title} is almost here. Your QR codes are in the email called "Your tickets for ${booking.event.title}". Keep them ready for the gate.`)}
        ${facts(bookingFacts(booking))}
        ${eventUrl ? button('See the event', eventUrl) : html``}
      `,
    });
  }

  private eventUrl(booking: BookingMail): string {
    const site = this.siteUrl();
    return site ? `${site.replace(/\/$/, '')}/events/${booking.event.slug}` : '';
  }

  /** The guest's own page. Empty for a booking from before its link was kept. */
  private orderUrl(booking: BookingMail): string {
    const site = this.siteUrl();
    if (!site || !booking.tokenCiphertext) return '';
    return `${site.replace(/\/$/, '')}/orders/${decryptTicketToken(booking.tokenCiphertext, this.config.getOrThrow<string>('TICKET_TOKEN_SECRET'))}`;
  }

  private amountOf(booking: BookingMail, payload: Record<string, unknown>): string {
    const payment = this.paymentFor(booking, payload);
    return formatMoney(payment?.amountMinor ?? booking.totalMinor, payment?.currency ?? booking.currency);
  }

  private paymentFor(
    booking: BookingMail,
    payload: Record<string, unknown>,
  ): BookingMail['payments'][number] | undefined {
    const paymentId =
      typeof payload.paymentId === 'string' ? payload.paymentId : undefined;
    return (
      booking.payments.find((payment) => payment.id === paymentId) ??
      booking.payments[0]
    );
  }

  private async loadBooking(bookingId: string): Promise<BookingMail | null> {
    return this.prisma.booking.findUnique({
      where: { id: bookingId },
      select: {
        id: true,
        code: true,
        status: true,
        currency: true,
        totalMinor: true,
        buyerName: true,
        buyerEmail: true,
        expiresAt: true,
        tokenCiphertext: true,
        user: { select: { email: true, firstName: true } },
        event: {
          select: {
            title: true,
            slug: true,
            startsAt: true,
            duration: true,
            venue: { select: { name: true, city: true } },
          },
        },
        slot: { select: { startsAt: true } },
        items: { select: { name: true, quantity: true } },
        tickets: {
          select: {
            position: true,
            tokenCiphertext: true,
            ticketType: { select: { name: true } },
          },
          orderBy: { position: 'asc' },
        },
        payments: {
          select: {
            id: true,
            amountMinor: true,
            currency: true,
            status: true,
            failureMessage: true,
            paidAt: true,
          },
          orderBy: { createdAt: 'desc' },
        },
      },
    });
  }

  async sendWaitlistJoined(input: { to: string; name: string; text: string; tickets: string; event: Pick<BookingMail['event'], 'title' | 'startsAt' | 'venue'> }): Promise<void> {
    await this.send({
      to: input.to,
      subject: `You're on the waitlist for ${input.event.title}`,
      face: { title: "You're on the waitlist", preview: "We'll email you if a spot opens up.", event: placeOf(input.event) },
      body: html`
        ${para(`Hi ${input.name}, ${input.text || "you're on the waitlist. If a spot opens up, we'll email you a link to claim it."}`)}
        ${facts([['Tickets', input.tickets]])}
      `,
    });
  }

  /** `message` comes first, as on an offer from the waitlist. */
  async sendPayLink(input: { bookingId: string; to: string; name: string; url: string; payBy: Date; message?: string }): Promise<void> {
    const booking = await this.loadBooking(input.bookingId);
    if (!booking) {
      throw new Error('Payment link mail is missing its booking');
    }
    const amount = formatMoney(booking.totalMinor, booking.currency);
    const by = formatWhen(input.payBy);
    if (booking.totalMinor === 0) {
      await this.send({
        to: input.to,
        subject: `A spot opened up for ${booking.event.title}`,
        face: { title: 'A spot is held for you', preview: `Book it by ${by} to keep it.`, event: eventOf(booking) },
        body: html`
          ${para(`Hi ${input.name}, ${input.message ?? 'your free tickets are held for you.'} Book it by ${by} to keep it. After that it goes to someone else.`)}
          ${facts([['To pay', 'Nothing, it is free'], ...bookingFacts(booking)])}
          ${button('Book it now', input.url)}
        `,
      });
      return;
    }
    await this.send({
      to: input.to,
      subject: input.message ? `A spot opened up for ${booking.event.title}` : `Pay for ${booking.event.title}`,
      face: { title: 'Your tickets are held for you', preview: `Pay ${amount} by ${by} to keep them.`, event: eventOf(booking) },
      body: html`
        ${para(input.message ? `Hi ${input.name}, ${input.message} Pay by ${by} to keep it. After that it goes to someone else.` : `Hi ${input.name}, pay by ${by} to keep your tickets. After that they go back on sale.`)}
        ${facts([['To pay', amount], ...bookingFacts(booking)])}
        ${button(`Pay ${amount}`, input.url)}
      `,
    });
  }

  private siteUrl(): string {
    return (
      this.config.get<string>('CUSTOMER_SITE_URL')?.trim() ||
      this.config.get<string>('CORS_ORIGINS')?.split(',')[0]?.trim() ||
      ''
    );
  }
}

type Picture = { cid: string; filename: string; content: Buffer; contentType: string };

function eventOf(booking: BookingMail): NonNullable<Face['event']> {
  return placeOf({ ...booking.event, startsAt: booking.slot?.startsAt ?? booking.event.startsAt });
}

function placeOf({ title, startsAt, venue, duration }: Pick<BookingMail['event'], 'title' | 'startsAt' | 'venue'> & { duration?: string | null }): NonNullable<Face['event']> {
  return { title, startsAt, endsOn: lastDay(startsAt, duration), place: venue.name.includes(venue.city) ? venue.name : `${venue.name}, ${venue.city}` };
}

/** The last day of an event over several days in a row, which the dashboard writes as "3 days". */
export function lastDay(startsAt: Date, duration?: string | null): Date | undefined {
  const days = Number(/^(\d+) days$/.exec(duration ?? '')?.[1] ?? 0);
  return days > 1 ? new Date(startsAt.getTime() + (days - 1) * 86_400_000) : undefined;
}

function bookingFacts(booking: BookingMail): [string, string][] {
  return [
    ['Tickets', booking.items.map((item) => `${item.quantity} ${item.name}`).join(', ')],
    ...(booking.code ? [['Booking', booking.code] as [string, string]] : []),
  ];
}

function authCopy(type: string): { subject: string; text: string; code: string } {
  if (type === 'PASSWORD_RESET') {
    return { subject: 'Reset your Tavaro password', text: 'Use this code to choose a new password. If you did not ask for it, you can ignore this email.', code: 'Code' };
  }
  if (type === 'LOGIN_CODE') {
    return { subject: 'Your Tavaro sign-in code', text: 'Enter this code to finish signing in. It works for 10 minutes. If you are not signing in, someone knows your password: change it now.', code: 'Code' };
  }
  if (type === 'ORGANIZER_INVITE') {
    return { subject: 'You were invited to an organizer team', text: 'You were invited to join an organizer team on Tavaro.', code: 'Invite reference' };
  }
  return { subject: 'Verify your Tavaro email', text: 'Use this code to confirm your email address.', code: 'Code' };
}

export function formatMoney(amountMinor: number, currency: string): string {
  return new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency,
    trailingZeroDisplay: 'stripIfInteger',
  }).format(amountMinor / 100);
}

export function formatWhen(value: Date): string {
  return new Intl.DateTimeFormat('en-IN', {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: 'Asia/Kolkata',
  })
    .format(value)
    .replace(/[AP]M$/, (half) => half.toLowerCase());
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function stringValue(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}
