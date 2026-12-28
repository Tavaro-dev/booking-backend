import { Injectable, type OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JobsService } from '../infrastructure/jobs/jobs.service.js';
import { BookingsService } from './bookings.service.js';

@Injectable()
export class BookingExpiryWorker implements OnModuleInit {
  constructor(
    private readonly bookings: BookingsService,
    private readonly config: ConfigService,
    private readonly jobs: JobsService,
  ) {}

  onModuleInit(): void {
    this.jobs.every(this.config.getOrThrow<number>('BOOKING_EXPIRY_INTERVAL_MS'), 'booking-expiry', () => this.bookings.expireDue());
  }
}
