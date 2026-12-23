import { ConfigService } from '@nestjs/config';
import { StatusService } from './status.service.js';

describe('StatusService', () => {
  it('returns a compact status payload by default', () => {
    const service = new StatusService({
      get: () => 'test',
    } as unknown as ConfigService);

    expect(service.getStatus()).toEqual({
      name: 'booking-backend',
      version: 'v1',
      status: 'ok',
    });
  });

  it('includes the environment when verbose is true', () => {
    const service = new StatusService({
      get: () => 'test',
    } as unknown as ConfigService);

    expect(service.getStatus(true)).toMatchObject({ environment: 'test' });
  });
});
