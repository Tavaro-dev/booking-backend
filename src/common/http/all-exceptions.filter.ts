import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import type { ApiErrorResponse } from './api-response.js';
import { getRequestId } from './request-id.middleware.js';

function redactPath(url: string): string {
  return url
    .replace(/\/orders\/[A-Za-z0-9_-]{16,}/g, '/orders/[redacted]')
    .replace(/token=[^&]+/gi, 'token=[redacted]');
}

const STATUS_CODES: Record<number, string> = {
  [HttpStatus.BAD_REQUEST]: 'BAD_REQUEST',
  [HttpStatus.UNAUTHORIZED]: 'UNAUTHORIZED',
  [HttpStatus.FORBIDDEN]: 'FORBIDDEN',
  [HttpStatus.NOT_FOUND]: 'NOT_FOUND',
  [HttpStatus.CONFLICT]: 'CONFLICT',
  [HttpStatus.UNPROCESSABLE_ENTITY]: 'UNPROCESSABLE_ENTITY',
  [HttpStatus.TOO_MANY_REQUESTS]: 'TOO_MANY_REQUESTS',
  [HttpStatus.SERVICE_UNAVAILABLE]: 'SERVICE_UNAVAILABLE',
};

@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger(AllExceptionsFilter.name);

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<Request>();
    const requestId = getRequestId(request);

    const status =
      exception instanceof HttpException
        ? exception.getStatus()
        : HttpStatus.INTERNAL_SERVER_ERROR;

    const { message, details } = this.readError(exception, status);
    const body: ApiErrorResponse = {
      success: false,
      error: {
        code:
          status === HttpStatus.BAD_REQUEST && details
            ? 'VALIDATION_ERROR'
            : (STATUS_CODES[status] ?? 'INTERNAL_ERROR'),
        message,
        ...(details === undefined ? {} : { details }),
      },
      meta: {
        requestId,
        timestamp: new Date().toISOString(),
      },
    };

    if (status >= 500) {
      this.logger.error(
        {
          requestId,
          method: request.method,
          path: redactPath(request.url),
          status,
        },
        exception instanceof Error ? exception.stack : undefined,
      );
    }

    response.status(status).json(body);
  }

  private readError(
    exception: unknown,
    status: number,
  ): { message: string; details?: unknown } {
    if (!(exception instanceof HttpException)) {
      return { message: 'Internal server error' };
    }

    const payload = exception.getResponse();
    if (typeof payload === 'string') {
      return { message: payload };
    }

    if (typeof payload === 'object' && payload !== null) {
      const record = payload as {
        message?: string | string[];
        error?: string;
      };
      if (Array.isArray(record.message)) {
        return {
          message: 'Validation failed',
          details: record.message,
        };
      }
      if (typeof record.message === 'object' && record.message !== null) {
        return {
          message: record.error ?? 'Request failed',
          details: record.message,
        };
      }
      return {
        message:
          (typeof record.message === 'string' ? record.message : undefined) ??
          record.error ??
          exception.message,
      };
    }

    return {
      message: status >= 500 ? 'Internal server error' : exception.message,
    };
  }
}
