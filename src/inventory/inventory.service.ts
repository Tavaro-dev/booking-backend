import {
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { Redis } from 'ioredis';
import type { Prisma } from '../generated/prisma/client.js';
import { REDIS } from '../infrastructure/redis/redis.constants.js';
import { PrismaService } from '../prisma/prisma.service.js';

export type LockedInventory = {
  id: string;
  ticketTypeId: string;
  totalQuantity: number;
  reservedQuantity: number;
  soldQuantity: number;
  version: number;
};

type InventoryRow = {
  id: string;
  ticket_type_id: string;
  total_quantity: number;
  reserved_quantity: number;
  sold_quantity: number;
  version: number;
};

export type AvailabilityPayload = {
  eventId: string;
  ticketTypes: {
    ticketTypeId: string;
    name: string;
    priceMinor: number;
    currency: string;
    minPerOrder: number;
    maxPerOrder: number;
    availableQuantity: number;
  }[];
};

@Injectable()
export class InventoryService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(REDIS) private readonly redis: Redis,
  ) {}

  async getAvailability(eventId: string): Promise<AvailabilityPayload> {
    const cached = await this.readCache(eventId);
    if (cached) {
      return cached;
    }

    const event = await this.prisma.event.findFirst({
      where: { id: eventId, status: 'PUBLISHED', organizer: { status: 'ACTIVE' } },
      select: { id: true },
    });
    if (!event) {
      throw new NotFoundException('Event not found');
    }

    const ticketTypes = await this.prisma.ticketType.findMany({
      where: { eventId },
      include: { inventory: true },
      orderBy: { sortOrder: 'asc' },
    });

    const payload = {
      eventId,
      ticketTypes: ticketTypes.map((ticketType) => {
        const total = ticketType.inventory?.totalQuantity ?? 0;
        const reserved = ticketType.inventory?.reservedQuantity ?? 0;
        const sold = ticketType.inventory?.soldQuantity ?? 0;
        return {
          ticketTypeId: ticketType.id,
          name: ticketType.name,
          priceMinor: ticketType.priceMinor,
          currency: ticketType.currency,
          minPerOrder: ticketType.minPerOrder,
          maxPerOrder: ticketType.maxPerOrder,
          availableQuantity: Math.max(0, total - reserved - sold),
        };
      }),
    };

    await this.writeCache(eventId, payload);
    return payload;
  }

  async lockInventories(
    tx: Prisma.TransactionClient,
    ticketTypeIds: string[],
  ): Promise<LockedInventory[]> {
    const ordered = [...new Set(ticketTypeIds)].sort();
    const locked: LockedInventory[] = [];

    for (const ticketTypeId of ordered) {
      const rows = await tx.$queryRaw<InventoryRow[]>`
        SELECT id, ticket_type_id, total_quantity, reserved_quantity, sold_quantity, version
        FROM ticket_inventories
        WHERE ticket_type_id = ${ticketTypeId}::uuid
        FOR UPDATE
      `;
      const row = rows[0];
      if (!row) {
        throw new NotFoundException('Ticket inventory not found');
      }
      locked.push({
        id: row.id,
        ticketTypeId: row.ticket_type_id,
        totalQuantity: Number(row.total_quantity),
        reservedQuantity: Number(row.reserved_quantity),
        soldQuantity: Number(row.sold_quantity),
        version: Number(row.version),
      });
    }

    return locked;
  }

  async reserve(
    tx: Prisma.TransactionClient,
    inventory: LockedInventory,
    quantity: number,
  ): Promise<void> {
    const updated = await tx.$executeRaw`
      UPDATE ticket_inventories
      SET reserved_quantity = reserved_quantity + ${quantity},
          version = version + 1,
          updated_at = NOW()
      WHERE id = ${inventory.id}::uuid
        AND reserved_quantity + sold_quantity + ${quantity} <= total_quantity
    `;
    if (updated !== 1) {
      throw new ConflictException('Not enough tickets available');
    }
  }

  async release(
    tx: Prisma.TransactionClient,
    inventoryId: string,
    quantity: number,
  ): Promise<void> {
    const updated = await tx.$executeRaw`
      UPDATE ticket_inventories
      SET reserved_quantity = reserved_quantity - ${quantity},
          version = version + 1,
          updated_at = NOW()
      WHERE id = ${inventoryId}::uuid
        AND reserved_quantity >= ${quantity}
    `;
    if (updated !== 1) {
      throw new ConflictException('Unable to release reserved inventory');
    }
  }

  async confirmSale(
    tx: Prisma.TransactionClient,
    inventoryId: string,
    quantity: number,
  ): Promise<void> {
    const updated = await tx.$executeRaw`
      UPDATE ticket_inventories
      SET reserved_quantity = reserved_quantity - ${quantity},
          sold_quantity = sold_quantity + ${quantity},
          version = version + 1,
          updated_at = NOW()
      WHERE id = ${inventoryId}::uuid
        AND reserved_quantity >= ${quantity}
        AND reserved_quantity + sold_quantity <= total_quantity
    `;
    if (updated !== 1) {
      throw new ConflictException('Unable to confirm ticket sale');
    }
  }

  async releaseSold(
    tx: Prisma.TransactionClient,
    inventoryId: string,
    quantity: number,
  ): Promise<void> {
    const updated = await tx.$executeRaw`
      UPDATE ticket_inventories
      SET sold_quantity = sold_quantity - ${quantity},
          version = version + 1,
          updated_at = NOW()
      WHERE id = ${inventoryId}::uuid
        AND sold_quantity >= ${quantity}
    `;
    if (updated !== 1) {
      throw new ConflictException('Unable to release sold inventory');
    }
  }

  async invalidate(eventId: string): Promise<void> {
    try {
      await this.redis.del(this.cacheKey(eventId));
    } catch {
      // Availability is authoritative in PostgreSQL; cache misses are safe.
    }
  }

  private cacheKey(eventId: string): string {
    return `availability:${eventId}`;
  }

  private async readCache(eventId: string): Promise<AvailabilityPayload | null> {
    try {
      const raw = await this.redis.get(this.cacheKey(eventId));
      return raw ? (JSON.parse(raw) as AvailabilityPayload) : null;
    } catch {
      return null;
    }
  }

  private async writeCache(
    eventId: string,
    payload: AvailabilityPayload,
  ): Promise<void> {
    try {
      await this.redis.set(
        this.cacheKey(eventId),
        JSON.stringify(payload),
        'EX',
        2,
      );
    } catch {
      // Ignore cache write failures.
    }
  }
}
