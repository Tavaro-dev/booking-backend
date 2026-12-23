import {
  FileMailTransport,
  InMemoryMailTransport,
  SmtpTransport,
  type MailTransport,
} from '@nestjs/mail';
import type { ConfigService } from '@nestjs/config';

export function createMailTransport(config: ConfigService): MailTransport {
  const nodeEnv = config.get<string>('NODE_ENV') ?? 'development';
  if (nodeEnv === 'test') {
    return new InMemoryMailTransport();
  }

  const smtpUrl = config.get<string>('SMTP_URL')?.trim();
  if (smtpUrl) {
    return new SmtpTransport({ url: smtpUrl, pool: true });
  }

  if (nodeEnv === 'production') {
    throw new Error('SMTP_URL is required in production');
  }

  return new FileMailTransport({
    directory: config.get<string>('MAIL_DIRECTORY') ?? 'var/mail',
  });
}
