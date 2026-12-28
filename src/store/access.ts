import { ForbiddenException, NotFoundException } from '@nestjs/common';
import type { AuthUser } from '../auth/types/auth-user.js';
import type { Prisma } from '../generated/prisma/client.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import type { Answer, Sums } from './offer.js';

/** What an admin can switch off for one person in the office. */
export const POWERS = { cancel: 'cancel events and bookings', refund: 'send refunds', export: 'download customers' } as const;
export type Power = keyof typeof POWERS;

/** Who may do what in the store, and the few things all of its services need. */
export abstract class StoreAccess {
  protected abstract readonly prisma: PrismaService;

  staffRole(user: AuthUser): 'admin' | 'organizer' | 'gate' {
    if (user.roles.includes('ADMIN') || user.roles.includes('SUPER_ADMIN')) {
      return 'admin';
    }
    if (
      user.roles.includes('ORGANIZER') ||
      user.roles.includes('ORGANIZER_STAFF')
    ) {
      return 'organizer';
    }
    if (user.roles.includes('GATE_STAFF')) {
      return 'gate';
    }
    throw new ForbiddenException('Staff only');
  }

  requireOrganizer(user: AuthUser) {
    if (this.staffRole(user) === 'gate') {
      throw new ForbiddenException('Gate staff cannot manage events');
    }
  }

  requireGate(user: AuthUser) {
    this.staffRole(user);
  }

  requireAdmin(user: AuthUser) {
    if (this.staffRole(user) !== 'admin') {
      throw new ForbiddenException('Admin only');
    }
  }

  async organizerIdFor(user: AuthUser): Promise<string> {
    if (user.organizerIds[0]) {
      return user.organizerIds[0];
    }
    if (this.staffRole(user) !== 'admin') {
      throw new ForbiddenException('This account is not linked to an organizer');
    }
    const organizer = await this.prisma.organizer.findFirst({
      where: { status: 'ACTIVE' },
      orderBy: { createdAt: 'asc' },
    });
    if (!organizer) {
      throw new NotFoundException('No organizer is configured');
    }
    return organizer.id;
  }

  /** What this person may not do, though others with their role may. Never an admin. */
  async blockedPowers(user: AuthUser): Promise<string[]> {
    if (this.staffRole(user) === 'admin') {
      return [];
    }
    const member = await this.prisma.organizerMember.findFirst({
      where: { userId: user.id, organizerId: await this.organizerIdFor(user) },
      select: { blockedPowers: true },
    });
    return member?.blockedPowers ?? [];
  }

  async requirePower(user: AuthUser, power: Power): Promise<void> {
    if ((await this.blockedPowers(user)).includes(power)) {
      throw new ForbiddenException(`Your account can't ${POWERS[power]}. Ask an admin.`);
    }
  }

  protected async audit(actorUserId: string | null, action: string, resourceId: string) {
    await this.prisma.auditLog.create({
      data: {
        actorUserId,
        action,
        resourceType: 'store',
        resourceId,
      },
    });
  }

  protected isUuid(value: string) {
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      value,
    );
  }

  protected asExtras(value: Prisma.JsonValue): Sums['extras'] {
    return Array.isArray(value)
      ? value.flatMap((item) => {
          if (!item || typeof item !== 'object' || Array.isArray(item)) return [];
          const row = item as Record<string, unknown>;
          return typeof row.id === 'string' &&
            typeof row.name === 'string' &&
            typeof row.price === 'number' &&
            typeof row.count === 'number'
            ? [{ id: row.id, name: row.name, price: row.price, count: row.count }]
            : [];
        })
      : [];
  }

  protected asAnswers(value: Prisma.JsonValue): Answer[] {
    return Array.isArray(value)
      ? value.flatMap((item) => {
          if (!item || typeof item !== 'object' || Array.isArray(item)) return [];
          const row = item as Record<string, unknown>;
          return typeof row.id === 'string' &&
            typeof row.n === 'number' &&
            typeof row.question === 'string' &&
            typeof row.value === 'string'
            ? [{ id: row.id, n: row.n, question: row.question, value: row.value }]
            : [];
        })
      : [];
  }
}
