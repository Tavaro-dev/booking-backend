import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { MailModule } from '@nestjs/mail';
import { PrismaModule } from '../prisma/prisma.module.js';
import { BookingMailService } from './booking-mail.service.js';
import { createMailTransport } from './mail.transport.js';

@Module({
  imports: [
    PrismaModule,
    MailModule.forRootAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        transport: createMailTransport(config),
        from:
          config.get<string>('MAIL_FROM') ??
          'Tavaro Tickets <noreply@booking.local>',
      }),
    }),
  ],
  providers: [BookingMailService],
  exports: [BookingMailService, MailModule],
})
export class BookingMailModule {}
