import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import type { AuthUser } from '../auth/types/auth-user.js';
import { PaginationQueryDto } from '../common/dto/pagination-query.dto.js';
import { CreateSettlementDto } from './dto/create-settlement.dto.js';
import { SettlementsService } from './settlements.service.js';

@ApiTags('settlements')
@ApiBearerAuth()
@Controller({
  path: 'organizers/:organizerId/settlements',
  version: '1',
})
export class SettlementsController {
  constructor(private readonly settlements: SettlementsService) {}

  @Post()
  @ApiOperation({ summary: 'Create an organizer settlement for a period' })
  create(
    @CurrentUser() user: AuthUser,
    @Param('organizerId', ParseUUIDPipe) organizerId: string,
    @Body() dto: CreateSettlementDto,
  ) {
    return this.settlements.create(user, organizerId, dto);
  }

  @Get()
  @ApiOperation({ summary: 'Settlement history for an organizer' })
  list(
    @CurrentUser() user: AuthUser,
    @Param('organizerId', ParseUUIDPipe) organizerId: string,
    @Query() query: PaginationQueryDto,
  ) {
    return this.settlements.list(user, organizerId, query);
  }

  @Get(':settlementId')
  @ApiOperation({ summary: 'Get one settlement and reconciliation records' })
  get(
    @CurrentUser() user: AuthUser,
    @Param('organizerId', ParseUUIDPipe) organizerId: string,
    @Param('settlementId', ParseUUIDPipe) settlementId: string,
  ) {
    return this.settlements.get(user, organizerId, settlementId);
  }

  @Post(':settlementId/pay')
  @ApiOperation({ summary: 'Mark a settlement as paid' })
  pay(
    @CurrentUser() user: AuthUser,
    @Param('organizerId', ParseUUIDPipe) organizerId: string,
    @Param('settlementId', ParseUUIDPipe) settlementId: string,
  ) {
    return this.settlements.markPaid(user, organizerId, settlementId);
  }
}
