import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { html, Mailer, type SafeHtml } from '@nestjs/mail';
import QRCode from 'qrcode';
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
  user: { email: string; firstName: string } | null;
  event: {
    title: string;
    slug: string;
    startsAt: Date;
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
      await this.sendPaymentFailure(notification.id, to, name, booking, payload);
      return;
    }
    if (notification.type === 'tickets.delivered') {
      await this.sendTickets(notification.id, to, name, booking);
      return;
    }

    await this.mailer.send({
      to,
      subject: this.noticeSubject(notification.type, booking),
      html: html`
        <p>Hi ${name},</p>
        <p>${this.noticeBody(notification.type, booking, payload)}</p>
      `,
      idempotencyKey: notification.id,
    });
  }

  async sendAuth(input: {
    to: string;
    type: string;
    token: string;
  }): Promise<void> {
    const copy = authCopy(input.type, input.token);
    await this.mailer.send({
      to: input.to,
      subject: copy.subject,
      html: copy.html,
    });
  }

  private async sendPaymentSuccess(
    notificationId: string,
    to: string,
    name: string,
    booking: BookingMail | null,
    payload: Record<string, unknown>,
  ): Promise<void> {
    if (!booking) {
      throw new Error('Payment success mail is missing its booking');
    }
    const payment = this.paymentFor(booking, payload);
    const amount = formatMoney(
      payment?.amountMinor ?? booking.totalMinor,
      payment?.currency ?? booking.currency,
    );
    await this.mailer.send({
      to,
      subject: `Payment received for ${booking.event.title}`,
      html: html`
        <p>Hi ${name},</p>
        <p>Your payment of <strong>${amount}</strong> for ${booking.event.title} succeeded.</p>
        ${this.eventBlock(booking)}
        <p>Your tickets, with QR codes, arrive in a separate email.</p>
      `,
      idempotencyKey: notificationId,
    });
  }

  private async sendPaymentFailure(
    notificationId: string,
    to: string,
    name: string,
    booking: BookingMail | null,
    payload: Record<string, unknown>,
  ): Promise<void> {
    if (!booking) {
      throw new Error('Payment failure mail is missing its booking');
    }
    const payment = this.paymentFor(booking, payload);
    const amount = formatMoney(
      payment?.amountMinor ?? booking.totalMinor,
      payment?.currency ?? booking.currency,
    );
    const reason =
      payment?.failureMessage?.trim() || 'The payment did not go through.';
    const hold =
      booking.expiresAt && booking.expiresAt.getTime() > Date.now()
        ? html`<p>Your tickets stay held until ${formatWhen(booking.expiresAt)}. You can try the payment again from your booking page.</p>`
        : html`<p>If the hold has ended, start a new booking to try again.</p>`;

    await this.mailer.send({
      to,
      subject: `Payment failed for ${booking.event.title}`,
      html: html`
        <p>Hi ${name},</p>
        <p>Your payment of <strong>${amount}</strong> for ${booking.event.title} failed.</p>
        <p>${reason}</p>
        ${this.eventBlock(booking)}
        ${hold}
      `,
      idempotencyKey: notificationId,
    });
  }

  private async sendTickets(
    notificationId: string,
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
    const attachments: {
      cid: string;
      filename: string;
      content: Buffer;
      contentType: string;
    }[] = [];
    const rows: SafeHtml[] = [];

    for (const ticket of booking.tickets) {
      const code = ticket.tokenCiphertext
        ? decryptTicketToken(ticket.tokenCiphertext, secret)
        : '';
      const cid = `ticket-${ticket.position}@tavaro.mail`;
      if (code) {
        attachments.push({
          cid,
          filename: `ticket-${ticket.position}.png`,
          content: await QRCode.toBuffer(code, {
            errorCorrectionLevel: 'M',
            margin: 1,
            width: 320,
            type: 'png',
          }),
          contentType: 'image/png',
        });
      }
      rows.push(html`
        <table style="margin: 16px 0; border-collapse: collapse;">
          <tr>
            <td style="padding-right: 16px; vertical-align: top;">
              ${
                code
                  ? html`<img src="cid:${cid}" alt="QR code for ticket ${String(ticket.position)}" width="180" height="180" />`
                  : html`<p>QR unavailable</p>`
              }
            </td>
            <td style="vertical-align: top;">
              <p><strong>${ticket.ticketType.name}</strong></p>
              <p>Ticket ${String(ticket.position)}</p>
              ${code ? html`<p>Code: ${code}</p>` : html``}
              <p>Show this QR at the gate.</p>
            </td>
          </tr>
        </table>
      `);
    }

    await this.mailer.send({
      to,
      subject: `Your tickets for ${booking.event.title}`,
      html: html`
        <p>Hi ${name},</p>
        <p>Your tickets for ${booking.event.title} are ready.</p>
        ${this.eventBlock(booking)}
        ${rows}
      `,
      attachments,
      idempotencyKey: notificationId,
    });
  }

  private eventBlock(booking: BookingMail): SafeHtml {
    const startsAt = booking.slot?.startsAt ?? booking.event.startsAt;
    const site = this.siteUrl();
    const eventUrl = site
      ? `${site.replace(/\/$/, '')}/events/${booking.event.slug}`
      : '';
    return html`
      <p>
        ${booking.code ? html`Booking ${booking.code}<br />` : html``}
        ${formatWhen(startsAt)}<br />
        ${booking.event.venue.name}, ${booking.event.venue.city}
      </p>
      ${
        eventUrl
          ? html`<p><a href="${eventUrl}">View the event</a></p>`
          : html``
      }
    `;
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
        user: { select: { email: true, firstName: true } },
        event: {
          select: {
            title: true,
            slug: true,
            startsAt: true,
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

  async sendPayLink(input: {
    to: string;
    name: string;
    event: string;
    url: string;
    totalMinor: number;
    payBy: Date;
  }) {
    const amount = `₹${(input.totalMinor / 100).toLocaleString('en-IN')}`;
    const when = input.payBy.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });
    await this.mailer.send({
      to: input.to,
      subject: `Pay for ${input.event}`,
      html: html`
        <p>Hi ${input.name},</p>
        <p>Please pay ${amount} for ${input.event}.</p>
        <p><a href="${input.url}">Pay now</a></p>
        <p>This link is open until ${when}.</p>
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

  private noticeSubject(type: string, booking: BookingMail | null): string {
    if (type === 'refund.updated') {
      return booking
        ? `Refund update for ${booking.event.title}`
        : 'Refund update';
    }
    if (type === 'event.reminder') {
      return booking
        ? `Reminder: ${booking.event.title}`
        : 'Event reminder';
    }
    return 'Tavaro update';
  }

  private noticeBody(
    type: string,
    booking: BookingMail | null,
    payload: Record<string, unknown>,
  ): string {
    if (type === 'refund.updated') {
      const amount =
        typeof payload.amountMinor === 'number' && booking
          ? formatMoney(payload.amountMinor, booking.currency)
          : '';
      return amount
        ? `A refund of ${amount} was updated for ${booking?.event.title ?? 'your booking'}.`
        : 'A refund on your booking was updated.';
    }
    if (type === 'event.reminder') {
      const title =
        booking?.event.title ||
        (typeof payload.title === 'string' ? payload.title : 'your event');
      return `${title} starts within a day. Keep your ticket QR ready for the gate.`;
    }
    return 'There is an update on your Tavaro booking.';
  }
}

function authCopy(type: string, token: string): { subject: string; html: SafeHtml } {
  if (type === 'PASSWORD_RESET') {
    return {
      subject: 'Reset your Tavaro password',
      html: html`
        <p>Use this code to reset your password:</p>
        <p><strong>${token}</strong></p>
        <p>If you did not ask for this, you can ignore the email.</p>
      `,
    };
  }
  if (type === 'ORGANIZER_INVITE') {
    return {
      subject: 'You were invited to an organizer team',
      html: html`
        <p>You were invited to join an organizer team on Tavaro.</p>
        <p>Invite reference: ${token}</p>
      `,
    };
  }
  return {
    subject: 'Verify your Tavaro email',
    html: html`
      <p>Use this code to verify your email:</p>
      <p><strong>${token}</strong></p>
    `,
  };
}

export function formatMoney(amountMinor: number, currency: string): string {
  return new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency,
  }).format(amountMinor / 100);
}

export function formatWhen(value: Date): string {
  return new Intl.DateTimeFormat('en-IN', {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: 'Asia/Kolkata',
  }).format(value);
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function stringValue(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}
