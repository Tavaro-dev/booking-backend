import { Module } from '@nestjs/common';
import { RedisModule } from '../infrastructure/redis/redis.module.js';
import { OrganizersModule } from '../organizers/organizers.module.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { CategoriesController } from './categories.controller.js';
import { EventsController } from './events.controller.js';
import { EventsService } from './events.service.js';
import { OrganizerEventsController } from './organizer-events.controller.js';

@Module({
  imports: [PrismaModule, OrganizersModule, RedisModule],
  controllers: [
    CategoriesController,
    EventsController,
    OrganizerEventsController,
  ],
  providers: [EventsService],
})
export class EventsModule {}
