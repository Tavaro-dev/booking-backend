import { Controller, Get, Param, ParseUUIDPipe, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import type { AuthUser } from '../auth/types/auth-user.js';
import { PaginationQueryDto } from '../common/dto/pagination-query.dto.js';
import { TicketsService } from './tickets.service.js';

@ApiTags('tickets')
@ApiBearerAuth()
@Controller({ path: 'tickets', version: '1' })
export class TicketsController {
  constructor(private readonly tickets: TicketsService) {}

  @Get()
  @ApiOperation({ summary: 'List tickets owned by the signed-in user' })
  list(@CurrentUser() user: AuthUser, @Query() query: PaginationQueryDto) {
    return this.tickets.listMine(user, query);
  }

  @Get(':ticketId/download')
  @ApiOperation({ summary: 'Download a ticket QR code' })
  download(
    @CurrentUser() user: AuthUser,
    @Param('ticketId', ParseUUIDPipe) ticketId: string,
  ) {
    return this.tickets.download(user, ticketId);
  }

  @Get(':ticketId')
  @ApiOperation({ summary: 'Get one ticket and its QR payload' })
  get(
    @CurrentUser() user: AuthUser,
    @Param('ticketId', ParseUUIDPipe) ticketId: string,
  ) {
    return this.tickets.getMine(user, ticketId);
  }
}
