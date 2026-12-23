import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import type { AuthUser } from '../auth/types/auth-user.js';
import { CreateEventDto } from './dto/create-event.dto.js';
import { CreateTicketTypeDto } from './dto/create-ticket-type.dto.js';
import { EventQueryDto } from './dto/event-query.dto.js';
import { UpdateEventDto } from './dto/update-event.dto.js';
import { UpdateTicketTypeDto } from './dto/update-ticket-type.dto.js';
import { EventsService } from './events.service.js';

@ApiTags('organizer-events')
@ApiBearerAuth()
@Controller({ path: 'organizers/:organizerId/events', version: '1' })
export class OrganizerEventsController {
  constructor(private readonly events: EventsService) {}

  @Get()
  @ApiOperation({ summary: 'List events for an organizer, including drafts' })
  list(
    @CurrentUser() user: AuthUser,
    @Param('organizerId', ParseUUIDPipe) organizerId: string,
    @Query() query: EventQueryDto,
  ) {
    return this.events.listManaged(user, organizerId, query);
  }

  @Post()
  @ApiOperation({ summary: 'Create a draft event' })
  create(
    @CurrentUser() user: AuthUser,
    @Param('organizerId', ParseUUIDPipe) organizerId: string,
    @Body() dto: CreateEventDto,
  ) {
    return this.events.create(user, organizerId, dto);
  }

  @Get(':eventId')
  @ApiOperation({ summary: 'Get an organizer event' })
  get(
    @CurrentUser() user: AuthUser,
    @Param('organizerId', ParseUUIDPipe) organizerId: string,
    @Param('eventId', ParseUUIDPipe) eventId: string,
  ) {
    return this.events.getManaged(user, organizerId, eventId);
  }

  @Patch(':eventId')
  @ApiOperation({ summary: 'Update an organizer event' })
  update(
    @CurrentUser() user: AuthUser,
    @Param('organizerId', ParseUUIDPipe) organizerId: string,
    @Param('eventId', ParseUUIDPipe) eventId: string,
    @Body() dto: UpdateEventDto,
  ) {
    return this.events.update(user, organizerId, eventId, dto);
  }

  @Delete(':eventId')
  @ApiOperation({ summary: 'Delete a draft or unpublished event' })
  remove(
    @CurrentUser() user: AuthUser,
    @Param('organizerId', ParseUUIDPipe) organizerId: string,
    @Param('eventId', ParseUUIDPipe) eventId: string,
  ) {
    return this.events.remove(user, organizerId, eventId);
  }

  @Post(':eventId/publish')
  @HttpCode(200)
  @ApiOperation({ summary: 'Publish an event' })
  publish(
    @CurrentUser() user: AuthUser,
    @Param('organizerId', ParseUUIDPipe) organizerId: string,
    @Param('eventId', ParseUUIDPipe) eventId: string,
  ) {
    return this.events.publish(user, organizerId, eventId);
  }

  @Post(':eventId/unpublish')
  @HttpCode(200)
  @ApiOperation({ summary: 'Unpublish an event' })
  unpublish(
    @CurrentUser() user: AuthUser,
    @Param('organizerId', ParseUUIDPipe) organizerId: string,
    @Param('eventId', ParseUUIDPipe) eventId: string,
  ) {
    return this.events.unpublish(user, organizerId, eventId);
  }

  @Post(':eventId/ticket-types')
  @ApiOperation({ summary: 'Add a ticket type and inventory row' })
  addTicketType(
    @CurrentUser() user: AuthUser,
    @Param('organizerId', ParseUUIDPipe) organizerId: string,
    @Param('eventId', ParseUUIDPipe) eventId: string,
    @Body() dto: CreateTicketTypeDto,
  ) {
    return this.events.addTicketType(user, organizerId, eventId, dto);
  }

  @Patch(':eventId/ticket-types/:ticketTypeId')
  @ApiOperation({ summary: 'Update a ticket type price or quantity' })
  updateTicketType(
    @CurrentUser() user: AuthUser,
    @Param('organizerId', ParseUUIDPipe) organizerId: string,
    @Param('eventId', ParseUUIDPipe) eventId: string,
    @Param('ticketTypeId', ParseUUIDPipe) ticketTypeId: string,
    @Body() dto: UpdateTicketTypeDto,
  ) {
    return this.events.updateTicketType(
      user,
      organizerId,
      eventId,
      ticketTypeId,
      dto,
    );
  }

  @Delete(':eventId/ticket-types/:ticketTypeId')
  @ApiOperation({ summary: 'Delete an unsold ticket type' })
  removeTicketType(
    @CurrentUser() user: AuthUser,
    @Param('organizerId', ParseUUIDPipe) organizerId: string,
    @Param('eventId', ParseUUIDPipe) eventId: string,
    @Param('ticketTypeId', ParseUUIDPipe) ticketTypeId: string,
  ) {
    return this.events.removeTicketType(
      user,
      organizerId,
      eventId,
      ticketTypeId,
    );
  }
}
