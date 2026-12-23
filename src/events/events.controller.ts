import { Controller, Get, Param, Query } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Public } from '../auth/decorators/public.decorator.js';
import { EventQueryDto } from './dto/event-query.dto.js';
import { EventsService } from './events.service.js';

@ApiTags('events')
@Public()
@Controller({ path: 'events', version: '1' })
export class EventsController {
  constructor(private readonly events: EventsService) {}

  @Get()
  @ApiOperation({ summary: 'Search and browse published events' })
  list(@Query() query: EventQueryDto) {
    return this.events.listPublic(query);
  }

  @Get(':idOrSlug')
  @ApiOperation({ summary: 'Get a published event by id or slug' })
  get(@Param('idOrSlug') idOrSlug: string) {
    return this.events.getPublic(idOrSlug);
  }
}
