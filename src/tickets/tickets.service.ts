import {
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import QRCode from 'qrcode';
import type { Prisma } from '../generated/prisma/client.js';
import { pageParams, pageResult } from '../common/pagination.js';
import type { PaginationQueryDto } from '../common/dto/pagination-query.dto.js';
import { createOpaqueToken, hashToken } from '../auth/crypto/token-hash.js';
import { readableTicketCode } from '../store/codes.js';
import type { AuthUser } from '../auth/types/auth-user.js';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  decryptTicketToken,
  encryptTicketToken,
} from './ticket-token.crypto.js';
import type { VerifyTicketDto } from './dto/verify-ticket.dto.js';

const TICKET_INCLUDE = {
  event: { select: { id: true, title: true, slug: true, startsAt: true } },
  ticketType: { select: { id: true, name: true } },
} satisfies Prisma.TicketInclude;

@Injectable()
export class TicketsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
  ) {}

  async issueForBooking(bookingId: string): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      // Razorpay reports one payment twice at the same moment. The second waits here, then finds the tickets made.
      await tx.$queryRaw`SELECT id FROM bookings WHERE id = ${bookingId}::uuid FOR UPDATE`;
      const booking = await tx.booking.findUnique({
        where: { id: bookingId },
        include: { items: true, tickets: { select: { id: true } } },
      });
      if (!booking || booking.status !== 'CONFIRMED') {
        return;
      }

      const expected = booking.items.reduce(
        (sum, item) => sum + item.quantity * (item.admits || 1),
        0,
      );
      if (booking.tickets.length >= expected) {
        return;
      }

      const secret = this.config.getOrThrow<string>('TICKET_TOKEN_SECRET');
      const existingByItem = await tx.ticket.groupBy({
        by: ['bookingItemId'],
        where: { bookingId },
        _count: { _all: true },
      });
      const counts = new Map(
        existingByItem.map((row) => [row.bookingItemId, row._count._all]),
      );

      const rows: Prisma.TicketCreateManyInput[] = [];
      let position = booking.tickets.length;
      for (const item of booking.items) {
        const people = item.quantity * (item.admits || 1);
        const already = counts.get(item.id) ?? 0;
        for (let index = already; index < people; index += 1) {
          const token = booking.tokenHash
            ? readableTicketCode()
            : createOpaqueToken();
          position += 1;
          rows.push({
            bookingId: booking.id,
            bookingItemId: item.id,
            eventId: booking.eventId,
            ticketTypeId: item.ticketTypeId,
            userId: booking.userId,
            tokenHash: hashToken(token),
            tokenCiphertext: encryptTicketToken(token, secret),
            position,
            status: 'VALID',
          });
        }
      }

      if (rows.length > 0) {
        await tx.ticket.createMany({ data: rows });
      }
    });
  }

  async markRefunded(bookingId: string): Promise<void> {
    await this.prisma.ticket.updateMany({
      where: {
        bookingId,
        status: { in: ['VALID', 'CHECKED_IN'] },
      },
      data: { status: 'REFUNDED' },
    });
  }

  async listMine(user: AuthUser, query: PaginationQueryDto) {
    const { page, limit, skip } = pageParams(query);
    const where = { userId: user.id };
    const total = await this.prisma.ticket.count({ where });
    const tickets = await this.prisma.ticket.findMany({
      where,
      include: TICKET_INCLUDE,
      orderBy: { createdAt: 'desc' },
      skip,
      take: limit,
    });
    return pageResult(
      tickets.map((ticket) => this.toTicket(ticket)),
      total,
      page,
      limit,
    );
  }

  async getMine(user: AuthUser, ticketId: string) {
    const ticket = await this.requireReadableTicket(user, ticketId);
    return this.toTicketDetail(ticket);
  }

  async download(user: AuthUser, ticketId: string) {
    const ticket = await this.requireReadableTicket(user, ticketId);
    const detail = await this.toTicketDetail(ticket);
    if (!detail.qrPayload) {
      throw new NotFoundException('Ticket QR is unavailable');
    }
    return {
      ...detail,
      qrPngDataUrl: await QRCode.toDataURL(detail.qrPayload, {
        errorCorrectionLevel: 'M',
        margin: 1,
        width: 320,
      }),
    };
  }

  async verify(user: AuthUser, dto: VerifyTicketDto) {
    const ticket = await this.prisma.ticket.findUnique({
      where: { tokenHash: hashToken(dto.token) },
      include: {
        ...TICKET_INCLUDE,
        event: {
          select: {
            id: true,
            title: true,
            slug: true,
            startsAt: true,
            organizerId: true,
          },
        },
      },
    });

    if (!ticket) {
      return { valid: false, result: 'INVALID' as const };
    }

    const isOwner = ticket.userId === user.id;
    const isAdmin =
      user.roles.includes('ADMIN') || user.roles.includes('SUPER_ADMIN');
    const canScan = await this.canAccessEvent(user, ticket.event.organizerId);
    if (!isOwner && !isAdmin && !canScan) {
      throw new ForbiddenException('You cannot verify this ticket');
    }

    if (dto.eventId && dto.eventId !== ticket.eventId) {
      return {
        valid: false,
        result: 'WRONG_EVENT' as const,
        ticketId: ticket.id,
        status: ticket.status,
      };
    }

    const valid = ticket.status === 'VALID';
    return {
      valid,
      result: valid ? ('VALID' as const) : ticket.status,
      ticketId: ticket.id,
      status: ticket.status,
      eventId: ticket.eventId,
      checkedInAt: ticket.checkedInAt,
    };
  }

  async canAccessEvent(user: AuthUser, organizerId: string): Promise<boolean> {
    if (user.roles.includes('ADMIN') || user.roles.includes('SUPER_ADMIN')) {
      return true;
    }
    const member = await this.prisma.organizerMember.findUnique({
      where: {
        organizerId_userId: { organizerId, userId: user.id },
      },
    });
    return Boolean(
      member &&
        member.status === 'ACTIVE' &&
        (member.role === 'GATE' ||
          member.role === 'OWNER' ||
          member.role === 'STAFF'),
    );
  }

  private async requireReadableTicket(user: AuthUser, ticketId: string) {
    const ticket = await this.prisma.ticket.findUnique({
      where: { id: ticketId },
      include: TICKET_INCLUDE,
    });
    if (!ticket) {
      throw new NotFoundException('Ticket not found');
    }
    const isAdmin =
      user.roles.includes('ADMIN') || user.roles.includes('SUPER_ADMIN');
    if (ticket.userId !== user.id && !isAdmin) {
      throw new NotFoundException('Ticket not found');
    }
    return ticket;
  }

  private toTicket(ticket: {
    id: string;
    bookingId: string;
    eventId: string;
    ticketTypeId: string;
    status: string;
    checkedInAt: Date | null;
    createdAt: Date;
    event: { id: string; title: string; slug: string; startsAt: Date };
    ticketType: { id: string; name: string };
  }) {
    return {
      id: ticket.id,
      bookingId: ticket.bookingId,
      eventId: ticket.eventId,
      ticketTypeId: ticket.ticketTypeId,
      status: ticket.status,
      checkedInAt: ticket.checkedInAt,
      createdAt: ticket.createdAt,
      event: ticket.event,
      ticketType: ticket.ticketType,
    };
  }

  private async toTicketDetail(ticket: {
    id: string;
    bookingId: string;
    eventId: string;
    ticketTypeId: string;
    status: string;
    checkedInAt: Date | null;
    createdAt: Date;
    tokenCiphertext: string | null;
    event: { id: string; title: string; slug: string; startsAt: Date };
    ticketType: { id: string; name: string };
  }) {
    const qrPayload = ticket.tokenCiphertext
      ? decryptTicketToken(
          ticket.tokenCiphertext,
          this.config.getOrThrow<string>('TICKET_TOKEN_SECRET'),
        )
      : null;
    return {
      ...this.toTicket(ticket),
      qrPayload,
    };
  }
}
