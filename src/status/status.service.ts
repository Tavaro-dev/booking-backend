import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

@Injectable()
export class StatusService {
  constructor(private readonly config: ConfigService) {}

  getStatus(verbose = false) {
    return {
      name: 'booking-backend',
      version: 'v1',
      status: 'ok',
      ...(verbose
        ? { environment: this.config.get<string>('NODE_ENV') ?? 'development' }
        : {}),
    };
  }
}
