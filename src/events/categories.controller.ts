import { Body, Controller, Get, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Public } from '../auth/decorators/public.decorator.js';
import { Roles } from '../auth/decorators/roles.decorator.js';
import { CreateCategoryDto } from './dto/create-category.dto.js';
import { EventsService } from './events.service.js';

@ApiTags('event-categories')
@Controller({ path: 'event-categories', version: '1' })
export class CategoriesController {
  constructor(private readonly events: EventsService) {}

  @Public()
  @Get()
  @ApiOperation({ summary: 'List event categories' })
  list() {
    return this.events.listCategories();
  }

  @ApiBearerAuth()
  @Roles('ADMIN', 'SUPER_ADMIN')
  @Post()
  @ApiOperation({ summary: 'Create an event category' })
  create(@Body() dto: CreateCategoryDto) {
    return this.events.createCategory(dto);
  }
}
