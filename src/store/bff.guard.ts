import {
  CanActivate,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Request } from 'express';
import { fromTavaro } from '../common/http/guest.middleware.js';

@Injectable()
export class BffGuard implements CanActivate {
  constructor(private readonly config: ConfigService) {}

  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<Request>();
    if (!fromTavaro(request.header('x-bff-key'), this.config.get<string>('BFF_INTERNAL_KEY'))) {
      throw new UnauthorizedException('This API is only available to Tavaro apps');
    }
    return true;
  }
}
