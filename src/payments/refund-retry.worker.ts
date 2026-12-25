import {
  Injectable,
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PaymentsService } from './payments.service.js';

@Injectable()
export class RefundRetryWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RefundRetryWorker.name);
  private timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly payments: PaymentsService,
    private readonly config: ConfigService,
  ) {}

  onModuleInit(): void {
    if (
      this.config.get<string>('NODE_ENV') === 'test' ||
      this.config.get<string>('WORKERS_ENABLED') === 'false'
    ) {
      return;
    }
    this.timer = setInterval(() => {
      void this.payments.retryRefunds().catch((error: unknown) => {
        this.logger.warn(
          error instanceof Error ? error.message : 'Refund retry failed',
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
}
