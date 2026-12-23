import { Controller, Get, Param, ParseUUIDPipe } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Public } from '../auth/decorators/public.decorator.js';
import { InventoryService } from './inventory.service.js';

@ApiTags('inventory')
@Public()
@Controller({ path: 'events/:eventId/availability', version: '1' })
export class InventoryController {
  constructor(private readonly inventory: InventoryService) {}

  @Get()
  @ApiOperation({ summary: 'Published event ticket availability' })
  get(@Param('eventId', ParseUUIDPipe) eventId: string) {
    return this.inventory.getAvailability(eventId);
  }
}
