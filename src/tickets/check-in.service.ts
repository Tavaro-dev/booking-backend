import {
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import type { CheckInResult } from '../generated/prisma/client.js';
import { pageParams, pageResult } from '../common/pagination.js';
import type { PaginationQueryDto } from '../common/dto/pagination-query.dto.js';
import { hashToken } from '../auth/crypto/token-hash.js';
import type { AuthUser } from '../auth/types/auth-user.js';
import { PrismaService } from '../prisma/prisma.service.js';
import type { ScanTicketDto } from './dto/scan-ticket.dto.js';
import { TicketsService } from './tickets.service.js';

@Injectable()
export class CheckInService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tickets: TicketsService,
  ) {}

  async scan(user: AuthUser, dto: ScanTicketDto) {
    const event = await this.prisma.event.findUnique({
      where: { id: dto.eventId },
      select: { id: true, organizerId: true },
    });
    if (!event) {
      throw new ForbiddenException('You cannot check in tickets for this event');
    }

    const allowed = await this.tickets.canAccessEvent(user, event.organizerId);
    const ticket = await this.prisma.ticket.findUnique({
      where: { tokenHash: hashToken(dto.token) },
    });

    if (!allowed) {
      if (ticket) {
        await this.record(ticket.id, dto.eventId, user.id, 'UNAUTHORIZED', dto.notes);
      }
      throw new ForbiddenException('You cannot check in tickets for this event');
    }

    if (!ticket) {
      return {
        accepted: false,
        result: 'INVALID' as const,
      };
    }

    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`
        SELECT id FROM tickets WHERE id = ${ticket.id}::uuid FOR UPDATE
      `;
      const current = await tx.ticket.findUniqueOrThrow({
        where: { id: ticket.id },
      });

      let result: CheckInResult = 'SUCCESS';
      if (current.eventId !== dto.eventId) {
        result = 'WRONG_EVENT';
      } else if (current.status === 'CHECKED_IN') {
        result = 'DUPLICATE';
      } else if (current.status !== 'VALID') {
        result = 'INVALID';
      }

      if (result === 'SUCCESS') {
        const updated = await tx.ticket.updateMany({
          where: { id: current.id, status: 'VALID' },
          data: { status: 'CHECKED_IN', checkedInAt: new Date() },
        });
        if (updated.count !== 1) {
          result = 'DUPLICATE';
        }
      }

      const checkIn = await tx.checkIn.create({
        data: {
          ticketId: current.id,
          eventId: dto.eventId,
          staffUserId: user.id,
          result,
          notes: dto.notes,
        },
      });

      await tx.auditLog.create({
        data: {
          actorUserId: user.id,
          action: 'ticket.check_in',
          resourceType: 'ticket',
          resourceId: current.id,
          metadata: {
            eventId: dto.eventId,
            result,
            checkInId: checkIn.id,
          },
        },
      });

      return {
        accepted: result === 'SUCCESS',
        result,
        ticketId: current.id,
        checkInId: checkIn.id,
        checkedInAt: result === 'SUCCESS' ? checkIn.createdAt : current.checkedInAt,
      };
    });
  }

  async history(user: AuthUser, eventId: string, query: PaginationQueryDto) {
    const event = await this.prisma.event.findUnique({
      where: { id: eventId },
      select: { id: true, organizerId: true },
    });
    if (!event) {
      throw new ForbiddenException('You cannot view check-in history for this event');
    }
    const allowed = await this.tickets.canAccessEvent(user, event.organizerId);
    if (!allowed) {
      throw new ForbiddenException('You cannot view check-in history for this event');
    }

    const { page, limit, skip } = pageParams(query);
    const where = { eventId };
    const total = await this.prisma.checkIn.count({ where });
    const rows = await this.prisma.checkIn.findMany({
      where,
      include: {
        staffUser: {
          select: { id: true, email: true, firstName: true, lastName: true },
        },
      },
      orderBy: { createdAt: 'desc' },
      skip,
      take: limit,
    });

    return pageResult(
      rows.map((row) => ({
        id: row.id,
        ticketId: row.ticketId,
        eventId: row.eventId,
        result: row.result,
        notes: row.notes,
        createdAt: row.createdAt,
        staffUser: row.staffUser,
      })),
      total,
      page,
      limit,
    );
  }

  private async record(
    ticketId: string,
    eventId: string,
    staffUserId: string,
    result: CheckInResult,
    notes?: string,
  ) {
    const checkIn = await this.prisma.checkIn.create({
      data: { ticketId, eventId, staffUserId, result, notes },
    });
    await this.prisma.auditLog.create({
      data: {
        actorUserId: staffUserId,
        action: 'ticket.check_in',
        resourceType: 'ticket',
        resourceId: ticketId,
        metadata: { eventId, result, checkInId: checkIn.id },
      },
    });
  }
}
