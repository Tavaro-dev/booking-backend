import { Controller, Get, Param, ParseUUIDPipe } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { Roles } from '../auth/decorators/roles.decorator.js';
import type { AuthUser } from '../auth/types/auth-user.js';
import { AccessService } from './access.service.js';

@ApiTags('access')
@ApiBearerAuth()
@Controller({ path: 'access', version: '1' })
export class AccessController {
  constructor(private readonly access: AccessService) {}

  @Get('me')
  @ApiOperation({ summary: 'Any authenticated role' })
  me(@CurrentUser() user: AuthUser) {
    return this.access.me(user);
  }

  @Get('customer')
  @Roles('CUSTOMER')
  @ApiOperation({ summary: 'CUSTOMER only' })
  customer(@CurrentUser() user: AuthUser) {
    return this.access.roleProbe(user, 'CUSTOMER');
  }

  @Get('organizer')
  @Roles('ORGANIZER')
  @ApiOperation({ summary: 'ORGANIZER only' })
  organizer(@CurrentUser() user: AuthUser) {
    return this.access.roleProbe(user, 'ORGANIZER');
  }

  @Get('organizer-staff')
  @Roles('ORGANIZER_STAFF')
  @ApiOperation({ summary: 'ORGANIZER_STAFF only' })
  organizerStaff(@CurrentUser() user: AuthUser) {
    return this.access.roleProbe(user, 'ORGANIZER_STAFF');
  }

  @Get('gate')
  @Roles('GATE_STAFF')
  @ApiOperation({ summary: 'GATE_STAFF only' })
  gate(@CurrentUser() user: AuthUser) {
    return this.access.roleProbe(user, 'GATE_STAFF');
  }

  @Get('admin')
  @Roles('ADMIN', 'SUPER_ADMIN')
  @ApiOperation({ summary: 'ADMIN or SUPER_ADMIN' })
  admin(@CurrentUser() user: AuthUser) {
    return this.access.roleProbe(user, 'ADMIN');
  }

  @Get('super-admin')
  @Roles('SUPER_ADMIN')
  @ApiOperation({ summary: 'SUPER_ADMIN only' })
  superAdmin(@CurrentUser() user: AuthUser) {
    return this.access.roleProbe(user, 'SUPER_ADMIN');
  }

  @Get('organizers/:organizerId')
  @Roles('ORGANIZER', 'ORGANIZER_STAFF', 'ADMIN', 'SUPER_ADMIN')
  @ApiOperation({
    summary: 'Organizer resource isolated to members and platform admins',
  })
  organizerResource(
    @CurrentUser() user: AuthUser,
    @Param('organizerId', ParseUUIDPipe) organizerId: string,
  ) {
    return this.access.organizerResource(user, organizerId);
  }
}
