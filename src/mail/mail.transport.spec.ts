import { ConfigService } from '@nestjs/config';
import {
  FileMailTransport,
  InMemoryMailTransport,
  SmtpTransport,
} from '@nestjs/mail';
import { createMailTransport } from './mail.transport.js';

function config(values: Record<string, string>): ConfigService {
  return {
    get: (key: string) => values[key],
  } as ConfigService;
}

describe('createMailTransport', () => {
  it('keeps test mail in memory', () => {
    expect(createMailTransport(config({ NODE_ENV: 'test' }))).toBeInstanceOf(
      InMemoryMailTransport,
    );
  });

  it('sends through SMTP when SMTP_URL is set', () => {
    expect(
      createMailTransport(
        config({
          NODE_ENV: 'development',
          SMTP_URL: 'smtp://localhost:1025',
        }),
      ),
    ).toBeInstanceOf(SmtpTransport);
  });

  it('writes development mail to disk when SMTP is not configured', () => {
    expect(
      createMailTransport(config({ NODE_ENV: 'development' })),
    ).toBeInstanceOf(FileMailTransport);
  });
});
