import { validateEnv } from './env.validation.js';

describe('validateEnv', () => {
  it('applies development defaults when optional local values are omitted', () => {
    const result = validateEnv({ NODE_ENV: 'development' });

    expect(result.PORT).toBe(3000);
    expect(result.DATABASE_URL).toBe(
      'postgresql://booking:booking@localhost:5432/booking',
    );
    expect(result.REDIS_URL).toBe('redis://localhost:6379');
    expect(String(result.JWT_ACCESS_SECRET).length).toBeGreaterThanOrEqual(32);
    expect(result.WORKERS_ENABLED).toBe('true');
    expect(result.EVENT_CACHE_TTL_SECONDS).toBe(15);
    expect(result.THROTTLE_LIMIT).toBe(120);
  });

  it('rejects missing required production variables', () => {
    expect(() =>
      validateEnv({
        NODE_ENV: 'production',
        HOST: '0.0.0.0',
        PORT: '3000',
      }),
    ).toThrow(/Missing required production environment variables/);
  });

  it('rejects a wildcard CORS origin in production', () => {
    expect(() =>
      validateEnv({
        NODE_ENV: 'production',
        DATABASE_URL: 'postgresql://booking:booking@localhost:5432/booking',
        REDIS_URL: 'redis://localhost:6379',
        CORS_ORIGINS: '*',
        JWT_ACCESS_SECRET: 'production-jwt-access-secret-value-32',
        RAZORPAY_KEY_ID: 'rzp_live_example',
        RAZORPAY_KEY_SECRET: 'production-razorpay-key-secret',
        RAZORPAY_WEBHOOK_SECRET: 'production-razorpay-webhook-secret',
        TICKET_TOKEN_SECRET: 'production-ticket-token-secret-value',
        BFF_INTERNAL_KEY: 'production-bff-internal-key-value-32',
        SMTP_URL: 'smtp://smtp.example.com:587',
        MAIL_FROM: 'Tavaro Tickets <tickets@example.com>',
      }),
    ).toThrow(/explicit origins/);
  });

  it('accepts a complete production configuration', () => {
    const result = validateEnv({
      NODE_ENV: 'production',
      DATABASE_URL: 'postgresql://booking:secret@db.internal:5432/booking',
      REDIS_URL: 'redis://redis.internal:6379',
      CORS_ORIGINS: 'https://tickets.example.com',
      JWT_ACCESS_SECRET: 'production-jwt-access-secret-value-32',
      RAZORPAY_KEY_ID: 'rzp_live_example',
      RAZORPAY_KEY_SECRET: 'production-razorpay-key-secret',
      RAZORPAY_WEBHOOK_SECRET: 'production-razorpay-webhook-secret',
      TICKET_TOKEN_SECRET: 'production-ticket-token-secret-value',
      BFF_INTERNAL_KEY: 'production-bff-internal-key-value-32',
      PAYMENTS_MODE: 'razorpay',
      SMTP_URL: 'smtp://smtp.example.com:587',
      MAIL_FROM: 'Tavaro Tickets <tickets@example.com>',
    });

    expect(result.NODE_ENV).toBe('production');
    expect(result.PORT).toBe(3000);
    expect(result.PAYMENTS_MODE).toBe('razorpay');
    expect(result.WORKERS_ENABLED).toBe('true');
    expect(result.EVENT_CACHE_TTL_SECONDS).toBe(15);
  });
});
