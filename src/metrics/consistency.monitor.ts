import {
  Injectable,
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service.js';
import { MetricsService } from './metrics.service.js';

@Injectable()
export class ConsistencyMonitor implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ConsistencyMonitor.name);
  private timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly prisma: PrismaService,
    private readonly metrics: MetricsService,
    private readonly config: ConfigService,
  ) {}

  onModuleInit(): void {
    if (this.config.get<string>('NODE_ENV') === 'test') {
      return;
    }
    this.timer = setInterval(() => {
      void this.scan().catch((error: unknown) => {
        this.logger.warn(
          error instanceof Error ? error.message : 'Consistency scan failed',
        );
      });
    }, 60_000);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.timer) {
      clearInterval(this.timer);
    }
  }

  async scan(): Promise<number> {
    const inventoryMismatches = await this.prisma.$queryRaw<
      { count: bigint }[]
    >`
      SELECT COUNT(*)::bigint AS count
      FROM ticket_inventories inventory
      WHERE inventory.sold_quantity <> (
        SELECT COALESCE(SUM(reservation.quantity), 0)
        FROM inventory_reservations reservation
        WHERE reservation.inventory_id = inventory.id
          AND reservation.status = 'CONFIRMED'
      )
      OR EXISTS (
        SELECT 1
        FROM inventory_reservations reservation
        JOIN bookings booking ON booking.id = reservation.booking_id
        WHERE reservation.inventory_id = inventory.id
          AND booking.status = 'REFUNDED'
          AND reservation.status = 'CONFIRMED'
      )
    `;
    const unpaidConfirmed = await this.prisma.booking.count({
      where: {
        status: 'CONFIRMED',
        payments: { none: { status: { in: ['CAPTURED', 'PARTIALLY_REFUNDED'] } } },
      },
    });
    // Tickets are made just after a booking is confirmed, so the newest get a minute.
    const wrongTickets = await this.prisma.$queryRaw<{ code: string }[]>`
      SELECT COALESCE(booking.code, booking.id::text) AS code
      FROM bookings booking
      WHERE booking.status = 'CONFIRMED'
        AND booking.confirmed_at < now() - interval '1 minute'
        AND (SELECT COUNT(*) FROM tickets WHERE booking_id = booking.id) <> (
          SELECT COALESCE(SUM(quantity * GREATEST(admits, 1)), 0) FROM booking_items WHERE booking_id = booking.id
        )
    `;
    const count =
      Number(inventoryMismatches[0]?.count ?? 0) + unpaidConfirmed + wrongTickets.length;
    this.metrics.setInconsistencies(count);
    if (count > 0) {
      this.logger.error({
        alert: 'booking_inconsistency',
        inventoryMismatches: Number(inventoryMismatches[0]?.count ?? 0),
        unpaidConfirmed,
        wrongTickets: wrongTickets.slice(0, 20).map((row) => row.code),
      });
    }
    return count;
  }
}
