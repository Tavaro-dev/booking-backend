import {
  Injectable,
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { BookingsService } from './bookings.service.js';

@Injectable()
export class BookingExpiryWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(BookingExpiryWorker.name);
  private timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly bookings: BookingsService,
    private readonly config: ConfigService,
  ) {}

  onModuleInit(): void {
    if (
      this.config.get<string>('NODE_ENV') === 'test' ||
      this.config.get<string>('WORKERS_ENABLED') === 'false'
    ) {
      return;
    }
    const interval = this.config.getOrThrow<number>(
      'BOOKING_EXPIRY_INTERVAL_MS',
    );
    this.timer = setInterval(() => {
      void this.bookings.expireDue().catch((error: unknown) => {
        this.logger.warn(
          error instanceof Error ? error.message : 'Booking expiry failed',
        );
      });
    }, interval);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.timer) {
      clearInterval(this.timer);
    }
  }
}
