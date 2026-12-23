import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { checkInThrottleLimit } from '../common/http/throttle.constants.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { Roles } from '../auth/decorators/roles.decorator.js';
import type { AuthUser } from '../auth/types/auth-user.js';
import { PaginationQueryDto } from '../common/dto/pagination-query.dto.js';
import { CheckInService } from './check-in.service.js';
import { ScanTicketDto } from './dto/scan-ticket.dto.js';
import { VerifyTicketDto } from './dto/verify-ticket.dto.js';
import { TicketsService } from './tickets.service.js';

@ApiTags('check-in')
@ApiBearerAuth()
@Controller({ version: '1' })
export class CheckInController {
  constructor(
    private readonly checkIn: CheckInService,
    private readonly tickets: TicketsService,
  ) {}

  @Post('tickets/verify')
  @Throttle({
    default: {
      limit: () => checkInThrottleLimit(),
      ttl: 60_000,
    },
  })
  @HttpCode(200)
  @ApiOperation({ summary: 'Verify a ticket token without checking it in' })
  verify(@CurrentUser() user: AuthUser, @Body() dto: VerifyTicketDto) {
    return this.tickets.verify(user, dto);
  }

  @Post('check-in/scan')
  @Throttle({
    default: {
      limit: () => checkInThrottleLimit(),
      ttl: 60_000,
    },
  })
  @HttpCode(200)
  @Roles(
    'GATE_STAFF',
    'ORGANIZER',
    'ORGANIZER_STAFF',
    'ADMIN',
    'SUPER_ADMIN',
  )
  @ApiOperation({ summary: 'Scan a ticket and record check-in' })
  scan(@CurrentUser() user: AuthUser, @Body() dto: ScanTicketDto) {
    return this.checkIn.scan(user, dto);
  }

  @Get('events/:eventId/check-ins')
  @Roles(
    'GATE_STAFF',
    'ORGANIZER',
    'ORGANIZER_STAFF',
    'ADMIN',
    'SUPER_ADMIN',
  )
  @ApiOperation({ summary: 'Check-in history for an event' })
  history(
    @CurrentUser() user: AuthUser,
    @Param('eventId', ParseUUIDPipe) eventId: string,
    @Query() query: PaginationQueryDto,
  ) {
    return this.checkIn.history(user, eventId, query);
  }
}
