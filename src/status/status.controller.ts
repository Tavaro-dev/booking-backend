import { Controller, Get, Query } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import { Public } from '../auth/decorators/public.decorator.js';
import { StatusQueryDto } from './status-query.dto.js';
import { StatusService } from './status.service.js';

@ApiTags('status')
@Public()
@SkipThrottle()
@Controller({ path: 'status', version: '1' })
export class StatusController {
  constructor(private readonly status: StatusService) {}

  @Get()
  @ApiOperation({ summary: 'API status for the current version.' })
  @ApiOkResponse({ description: 'The API is reachable.' })
  getStatus(@Query() query: StatusQueryDto) {
    return this.status.getStatus(query.verbose === true);
  }
}
