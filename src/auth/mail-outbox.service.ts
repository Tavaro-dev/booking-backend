import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { BookingMailService } from '../mail/booking-mail.service.js';
import { PrismaService } from '../prisma/prisma.service.js';

export type OutboxMessage = {
  to: string;
  type: string;
  token: string;
};

@Injectable()
export class MailOutboxService {
  private readonly logger = new Logger(MailOutboxService.name);
  /** Only filled in tests: these hold codes that open an account. */
  private readonly messages: OutboxMessage[] = [];

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly mail: BookingMailService,
  ) {}

  async enqueue(userId: string, message: OutboxMessage): Promise<void> {
    await this.prisma.notification.create({
      data: {
        userId,
        type: message.type,
        channel: 'EMAIL',
        status: 'PENDING',
        payload: {
          to: message.to,
          template: message.type,
        },
      },
    });

    await this.deliver(userId, message);
  }

  async deliver(userId: string, message: OutboxMessage): Promise<void> {
    if (this.config.get<string>('NODE_ENV') === 'test') {
      this.messages.push(message);
    }
    try {
      await this.mail.sendAuth(message);
    } catch (error) {
      this.logger.error(
        {
          userId,
          type: message.type,
          reason: error instanceof Error ? error.message : 'mail_failed',
        },
        'Auth email delivery failed',
      );
    }

    if (this.config.get<string>('NODE_ENV') !== 'production') {
      this.logger.log(
        { userId, type: message.type },
        'Auth email queued for delivery',
      );
    }
  }

  latestFor(email: string, type: string): OutboxMessage | undefined {
    return [...this.messages]
      .reverse()
      .find((message) => message.to === email && message.type === type);
  }
}
