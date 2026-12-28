import 'reflect-metadata';
import { plainToInstance, Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  Max,
  Min,
  MinLength,
  validateSync,
} from 'class-validator';

export const APP_ENVIRONMENTS = ['development', 'test', 'production'] as const;
export type AppEnvironment = (typeof APP_ENVIRONMENTS)[number];

const LOG_LEVELS = [
  'fatal',
  'error',
  'warn',
  'log',
  'debug',
  'verbose',
] as const;

const DEV_DEFAULTS = {
  HOST: '0.0.0.0',
  PORT: '3000',
  LOG_LEVEL: 'log',
  DATABASE_URL: 'postgresql://booking:booking@localhost:5432/booking',
  DATABASE_POOL_MAX: '10',
  REDIS_URL: 'redis://localhost:6379',
  CORS_ORIGINS:
    'http://localhost:3001,http://localhost:3012,http://localhost:3013',
  JWT_ACCESS_SECRET: 'dev-only-jwt-access-secret-change-me!!',
  JWT_ISSUER: 'booking-backend',
  JWT_AUDIENCE: 'booking-api',
  JWT_ACCESS_TTL_SECONDS: '900',
  JWT_REFRESH_TTL_SECONDS: '1209600',
  BOOKING_HOLD_TTL_SECONDS: '600',
  BOOKING_EXPIRY_INTERVAL_MS: '5000',
  PAYMENTS_MODE: 'mock',
  RAZORPAY_KEY_ID: 'rzp_test_mock',
  RAZORPAY_KEY_SECRET: 'mock-razorpay-key-secret-32chars!!',
  RAZORPAY_WEBHOOK_SECRET: 'mock-razorpay-webhook-secret-32',
  TICKET_TOKEN_SECRET: 'dev-only-ticket-token-secret-change-me',
  PLATFORM_COMMISSION_BPS: '1000',
  EVENT_REMINDER_INTERVAL_MS: '60000',
  DASHBOARD_CACHE_TTL_SECONDS: '30',
  EVENT_CACHE_TTL_SECONDS: '15',
  WORKERS_ENABLED: 'true',
  THROTTLE_LIMIT: '120',
  MAIL_FROM: 'Tavaro Tickets <noreply@booking.local>',
  MAIL_DIRECTORY: 'var/mail',
  CUSTOMER_SITE_URL: 'http://localhost:3001',
} as const;

export class EnvironmentVariables {
  @IsIn(APP_ENVIRONMENTS)
  NODE_ENV: AppEnvironment;

  @IsString()
  @MinLength(1)
  HOST: string;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(65535)
  PORT: number;

  @IsIn(LOG_LEVELS)
  LOG_LEVEL: (typeof LOG_LEVELS)[number];

  @IsString()
  @Matches(/^postgres(ql)?:\/\//, {
    message: 'DATABASE_URL must be a PostgreSQL connection URL',
  })
  DATABASE_URL: string;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  DATABASE_POOL_MAX: number;

  @IsString()
  @Matches(/^rediss?:\/\//, {
    message: 'REDIS_URL must be a Redis connection URL',
  })
  REDIS_URL: string;

  @IsString()
  @MinLength(1)
  CORS_ORIGINS: string;

  @IsString()
  @MinLength(32)
  JWT_ACCESS_SECRET: string;

  @IsString()
  @MinLength(1)
  JWT_ISSUER: string;

  @IsString()
  @MinLength(1)
  JWT_AUDIENCE: string;

  @Type(() => Number)
  @IsInt()
  @Min(60)
  JWT_ACCESS_TTL_SECONDS: number;

  @Type(() => Number)
  @IsInt()
  @Min(300)
  JWT_REFRESH_TTL_SECONDS: number;

  @Type(() => Number)
  @IsInt()
  @Min(30)
  BOOKING_HOLD_TTL_SECONDS: number;

  @Type(() => Number)
  @IsInt()
  @Min(1000)
  BOOKING_EXPIRY_INTERVAL_MS: number;

  @IsIn(['mock', 'razorpay'])
  PAYMENTS_MODE: 'mock' | 'razorpay';

  @IsString()
  @MinLength(1)
  RAZORPAY_KEY_ID: string;

  @IsString()
  @MinLength(16)
  RAZORPAY_KEY_SECRET: string;

  @IsString()
  @MinLength(16)
  RAZORPAY_WEBHOOK_SECRET: string;

  @IsString()
  @MinLength(32)
  TICKET_TOKEN_SECRET: string;

  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(10000)
  PLATFORM_COMMISSION_BPS: number;

  @Type(() => Number)
  @IsInt()
  @Min(1000)
  EVENT_REMINDER_INTERVAL_MS: number;

  @Type(() => Number)
  @IsInt()
  @Min(5)
  @Max(300)
  DASHBOARD_CACHE_TTL_SECONDS: number;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(300)
  EVENT_CACHE_TTL_SECONDS: number;

  @IsIn(['true', 'false'])
  WORKERS_ENABLED: 'true' | 'false';

  /** Staff also need a code from their email to sign in. Off until every team member can read their email. */
  @IsOptional()
  @IsIn(['true', 'false'])
  STAFF_LOGIN_CODE?: 'true' | 'false';

  /** The booking fee guests pay, and the GST on it, in percent. 2 and 18 without these. */
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  @Max(20)
  BOOKING_FEE_PERCENT?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  @Max(50)
  BOOKING_FEE_GST_PERCENT?: number;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100000)
  THROTTLE_LIMIT: number;

  @IsOptional()
  @IsIn(['true', 'false'])
  SWAGGER_ENABLED?: 'true' | 'false';

  @IsOptional()
  @IsString()
  OBSERVE_APP_KEY?: string;

  @IsOptional()
  @IsString()
  OBSERVE_APP_SECRET?: string;

  @IsOptional()
  @IsString()
  BFF_INTERNAL_KEY?: string;

  @IsOptional()
  @IsString()
  METRICS_TOKEN?: string;

  @IsOptional()
  @IsString()
  SMTP_URL?: string;

  @IsString()
  @MinLength(3)
  MAIL_FROM: string;

  @IsString()
  @MinLength(1)
  MAIL_DIRECTORY: string;

  @IsString()
  @MinLength(1)
  CUSTOMER_SITE_URL: string;
}

function formatValidationErrors(
  errors: ReturnType<typeof validateSync>,
): string {
  return errors
    .flatMap((error) => Object.values(error.constraints ?? {}))
    .join('; ');
}

export function validateEnv(
  config: Record<string, unknown>,
): Record<string, unknown> {
  const nodeEnv =
    typeof config.NODE_ENV === 'string' && config.NODE_ENV.length > 0
      ? config.NODE_ENV
      : 'development';
  const merged: Record<string, unknown> = { ...config, NODE_ENV: nodeEnv };

  if (nodeEnv !== 'production') {
    for (const [key, value] of Object.entries(DEV_DEFAULTS)) {
      if (merged[key] === undefined || merged[key] === '') {
        merged[key] = value;
      }
    }
  }

  if (nodeEnv === 'production') {
    const missing = [
      'DATABASE_URL',
      'REDIS_URL',
      'CORS_ORIGINS',
      'JWT_ACCESS_SECRET',
      'RAZORPAY_KEY_ID',
      'RAZORPAY_KEY_SECRET',
      'RAZORPAY_WEBHOOK_SECRET',
      'TICKET_TOKEN_SECRET',
      'SMTP_URL',
      'MAIL_FROM',
    ].filter((key) => merged[key] === undefined || merged[key] === '');
    if (missing.length > 0) {
      throw new Error(
        `Missing required production environment variables: ${missing.join(', ')}`,
      );
    }
    if (
      typeof merged.CORS_ORIGINS === 'string' &&
      merged.CORS_ORIGINS.trim() === '*'
    ) {
      throw new Error(
        'CORS_ORIGINS must list explicit origins in production, not "*"',
      );
    }
    if (
      typeof merged.BFF_INTERNAL_KEY !== 'string' ||
      merged.BFF_INTERNAL_KEY.length < 32
    ) {
      throw new Error(
        'BFF_INTERNAL_KEY must be at least 32 characters in production',
      );
    }
    if (merged.PAYMENTS_MODE !== 'razorpay') {
      throw new Error('PAYMENTS_MODE must be razorpay in production');
    }
    merged.HOST ??= '0.0.0.0';
    merged.PORT ??= '3000';
    merged.LOG_LEVEL ??= 'log';
    merged.DATABASE_POOL_MAX ??= '10';
    merged.JWT_ISSUER ??= 'booking-backend';
    merged.JWT_AUDIENCE ??= 'booking-api';
    merged.JWT_ACCESS_TTL_SECONDS ??= '900';
    merged.JWT_REFRESH_TTL_SECONDS ??= '1209600';
    merged.BOOKING_HOLD_TTL_SECONDS ??= '600';
    merged.BOOKING_EXPIRY_INTERVAL_MS ??= '5000';
    merged.PAYMENTS_MODE ??= 'razorpay';
    merged.PLATFORM_COMMISSION_BPS ??= '1000';
    merged.EVENT_REMINDER_INTERVAL_MS ??= '60000';
    merged.DASHBOARD_CACHE_TTL_SECONDS ??= '30';
    merged.EVENT_CACHE_TTL_SECONDS ??= '15';
    merged.WORKERS_ENABLED ??= 'true';
    merged.THROTTLE_LIMIT ??= '120';
    merged.MAIL_DIRECTORY ??= 'var/mail';
    merged.CUSTOMER_SITE_URL ??= 'https://tavaro.in';
  }

  if (
    typeof merged.SMTP_URL === 'string' &&
    merged.SMTP_URL.length > 0 &&
    !/^smtps?:\/\//.test(merged.SMTP_URL)
  ) {
    throw new Error('SMTP_URL must start with smtp:// or smtps://');
  }

  const validated = plainToInstance(EnvironmentVariables, merged, {
    enableImplicitConversion: true,
  });
  const errors = validateSync(validated, {
    skipMissingProperties: false,
    whitelist: true,
    forbidUnknownValues: false,
  });

  if (errors.length > 0) {
    throw new Error(
      `Invalid environment configuration: ${formatValidationErrors(errors)}`,
    );
  }

  return {
    ...config,
    NODE_ENV: validated.NODE_ENV,
    HOST: validated.HOST,
    PORT: validated.PORT,
    LOG_LEVEL: validated.LOG_LEVEL,
    DATABASE_URL: validated.DATABASE_URL,
    DATABASE_POOL_MAX: validated.DATABASE_POOL_MAX,
    REDIS_URL: validated.REDIS_URL,
    CORS_ORIGINS: validated.CORS_ORIGINS,
    JWT_ACCESS_SECRET: validated.JWT_ACCESS_SECRET,
    JWT_ISSUER: validated.JWT_ISSUER,
    JWT_AUDIENCE: validated.JWT_AUDIENCE,
    JWT_ACCESS_TTL_SECONDS: validated.JWT_ACCESS_TTL_SECONDS,
    JWT_REFRESH_TTL_SECONDS: validated.JWT_REFRESH_TTL_SECONDS,
    BOOKING_HOLD_TTL_SECONDS: validated.BOOKING_HOLD_TTL_SECONDS,
    BOOKING_EXPIRY_INTERVAL_MS: validated.BOOKING_EXPIRY_INTERVAL_MS,
    PAYMENTS_MODE: validated.PAYMENTS_MODE,
    RAZORPAY_KEY_ID: validated.RAZORPAY_KEY_ID,
    RAZORPAY_KEY_SECRET: validated.RAZORPAY_KEY_SECRET,
    RAZORPAY_WEBHOOK_SECRET: validated.RAZORPAY_WEBHOOK_SECRET,
    TICKET_TOKEN_SECRET: validated.TICKET_TOKEN_SECRET,
    PLATFORM_COMMISSION_BPS: validated.PLATFORM_COMMISSION_BPS,
    EVENT_REMINDER_INTERVAL_MS: validated.EVENT_REMINDER_INTERVAL_MS,
    DASHBOARD_CACHE_TTL_SECONDS: validated.DASHBOARD_CACHE_TTL_SECONDS,
    EVENT_CACHE_TTL_SECONDS: validated.EVENT_CACHE_TTL_SECONDS,
    WORKERS_ENABLED: validated.WORKERS_ENABLED,
    THROTTLE_LIMIT: validated.THROTTLE_LIMIT,
    SWAGGER_ENABLED: validated.SWAGGER_ENABLED,
    OBSERVE_APP_KEY: validated.OBSERVE_APP_KEY,
    OBSERVE_APP_SECRET: validated.OBSERVE_APP_SECRET,
    BFF_INTERNAL_KEY: validated.BFF_INTERNAL_KEY,
    METRICS_TOKEN: validated.METRICS_TOKEN,
    SMTP_URL: validated.SMTP_URL,
    MAIL_FROM: validated.MAIL_FROM,
    MAIL_DIRECTORY: validated.MAIL_DIRECTORY,
    CUSTOMER_SITE_URL: validated.CUSTOMER_SITE_URL,
  };
}
