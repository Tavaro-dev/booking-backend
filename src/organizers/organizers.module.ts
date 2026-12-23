import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { OrganizerAccessService } from './organizer-access.service.js';
import { OrganizersController } from './organizers.controller.js';
import { OrganizersService } from './organizers.service.js';

@Module({
  imports: [PrismaModule, AuthModule],
  controllers: [OrganizersController],
  providers: [OrganizersService, OrganizerAccessService],
  exports: [OrganizerAccessService],
})
export class OrganizersModule {}
