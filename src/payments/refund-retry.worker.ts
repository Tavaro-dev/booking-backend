import { Injectable, type OnModuleInit } from '@nestjs/common';
import { JobsService } from '../infrastructure/jobs/jobs.service.js';
import { PaymentsService } from './payments.service.js';

@Injectable()
export class RefundRetryWorker implements OnModuleInit {
  constructor(
    private readonly payments: PaymentsService,
    private readonly jobs: JobsService,
  ) {}

  onModuleInit(): void {
    this.jobs.every(60_000, 'refund-retry', () => this.payments.retryRefunds());
    this.jobs.every(5 * 60_000, 'missed-payments', () => this.payments.findMissedPayments());
  }
}
