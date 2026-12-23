import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { Observable, map } from 'rxjs';
import { isApiEnvelope, type ApiSuccessResponse } from './api-response.js';
import { getRequestId } from './request-id.middleware.js';
import { SKIP_RESPONSE_TRANSFORM } from './skip-response-transform.decorator.js';

@Injectable()
export class TransformResponseInterceptor implements NestInterceptor {
  constructor(private readonly reflector: Reflector) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const skip = this.reflector.getAllAndOverride<boolean>(
      SKIP_RESPONSE_TRANSFORM,
      [context.getHandler(), context.getClass()],
    );

    if (skip || context.getType() !== 'http') {
      return next.handle();
    }

    const request = context.switchToHttp().getRequest<Request>();

    return next.handle().pipe(
      map((data: unknown) => {
        if (isApiEnvelope(data)) {
          return data;
        }

        const body: ApiSuccessResponse<unknown> = {
          success: true,
          data,
          meta: {
            requestId: getRequestId(request),
            timestamp: new Date().toISOString(),
          },
        };
        return body;
      }),
    );
  }
}
