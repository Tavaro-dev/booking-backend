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
  Put,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { Roles } from '../auth/decorators/roles.decorator.js';
import type { AuthUser } from '../auth/types/auth-user.js';
import { AssignPermissionsDto } from './dto/assign-permissions.dto.js';
import { CreateOrganizerDto } from './dto/create-organizer.dto.js';
import { InviteMemberDto } from './dto/invite-member.dto.js';
import { UpdateMemberDto } from './dto/update-member.dto.js';
import { UpdateOrganizerDto } from './dto/update-organizer.dto.js';
import { UpsertVenueDto } from './dto/upsert-venue.dto.js';
import { OrganizersService } from './organizers.service.js';

@ApiTags('organizers')
@ApiBearerAuth()
@Controller({ path: 'organizers', version: '1' })
export class OrganizersController {
  constructor(private readonly organizers: OrganizersService) {}

  // Its owner becomes an ORGANIZER everywhere, also at the organizer they only scan tickets for.
  @Post()
  @Roles('ADMIN', 'SUPER_ADMIN')
  @ApiOperation({ summary: 'Create an organizer profile (admins only)' })
  create(@CurrentUser() user: AuthUser, @Body() dto: CreateOrganizerDto) {
    return this.organizers.create(user, dto);
  }

  @Get('me')
  @ApiOperation({ summary: 'List organizers for the signed-in user' })
  listMine(@CurrentUser() user: AuthUser) {
    return this.organizers.listMine(user);
  }

  @Post('invites/:memberId/accept')
  @HttpCode(200)
  @ApiOperation({ summary: 'Accept an organizer staff invite' })
  acceptInvite(
    @CurrentUser() user: AuthUser,
    @Param('memberId', ParseUUIDPipe) memberId: string,
  ) {
    return this.organizers.acceptInvite(user, memberId);
  }

  @Get(':organizerId')
  @ApiOperation({ summary: 'Get an organizer the caller belongs to' })
  get(
    @CurrentUser() user: AuthUser,
    @Param('organizerId', ParseUUIDPipe) organizerId: string,
  ) {
    return this.organizers.getForMember(user, organizerId);
  }

  @Patch(':organizerId')
  @ApiOperation({ summary: 'Update an organizer profile' })
  update(
    @CurrentUser() user: AuthUser,
    @Param('organizerId', ParseUUIDPipe) organizerId: string,
    @Body() dto: UpdateOrganizerDto,
  ) {
    return this.organizers.update(user, organizerId, dto);
  }

  @Get(':organizerId/dashboard')
  @ApiOperation({ summary: 'Organizer dashboard totals' })
  dashboard(
    @CurrentUser() user: AuthUser,
    @Param('organizerId', ParseUUIDPipe) organizerId: string,
  ) {
    return this.organizers.dashboard(user, organizerId);
  }

  @Get(':organizerId/members')
  @ApiOperation({ summary: 'List organizer staff' })
  members(
    @CurrentUser() user: AuthUser,
    @Param('organizerId', ParseUUIDPipe) organizerId: string,
  ) {
    return this.organizers.listMembers(user, organizerId);
  }

  @Post(':organizerId/members')
  @ApiOperation({ summary: 'Invite organizer staff or gate staff' })
  invite(
    @CurrentUser() user: AuthUser,
    @Param('organizerId', ParseUUIDPipe) organizerId: string,
    @Body() dto: InviteMemberDto,
  ) {
    return this.organizers.invite(user, organizerId, dto);
  }

  @Patch(':organizerId/members/:memberId')
  @ApiOperation({ summary: 'Update an organizer member role' })
  updateMember(
    @CurrentUser() user: AuthUser,
    @Param('organizerId', ParseUUIDPipe) organizerId: string,
    @Param('memberId', ParseUUIDPipe) memberId: string,
    @Body() dto: UpdateMemberDto,
  ) {
    return this.organizers.updateMember(user, organizerId, memberId, dto);
  }

  @Put(':organizerId/members/:memberId/permissions')
  @ApiOperation({ summary: 'Replace organizer-specific member permissions' })
  assignPermissions(
    @CurrentUser() user: AuthUser,
    @Param('organizerId', ParseUUIDPipe) organizerId: string,
    @Param('memberId', ParseUUIDPipe) memberId: string,
    @Body() dto: AssignPermissionsDto,
  ) {
    return this.organizers.assignPermissions(
      user,
      organizerId,
      memberId,
      dto,
    );
  }

  @Delete(':organizerId/members/:memberId')
  @ApiOperation({ summary: 'Remove an organizer member' })
  removeMember(
    @CurrentUser() user: AuthUser,
    @Param('organizerId', ParseUUIDPipe) organizerId: string,
    @Param('memberId', ParseUUIDPipe) memberId: string,
  ) {
    return this.organizers.removeMember(user, organizerId, memberId);
  }

  @Get(':organizerId/venues')
  @ApiOperation({ summary: 'List organizer venues' })
  venues(
    @CurrentUser() user: AuthUser,
    @Param('organizerId', ParseUUIDPipe) organizerId: string,
  ) {
    return this.organizers.listVenues(user, organizerId);
  }

  @Post(':organizerId/venues')
  @ApiOperation({ summary: 'Create an organizer venue' })
  createVenue(
    @CurrentUser() user: AuthUser,
    @Param('organizerId', ParseUUIDPipe) organizerId: string,
    @Body() dto: UpsertVenueDto,
  ) {
    return this.organizers.createVenue(user, organizerId, dto);
  }

  @Patch(':organizerId/venues/:venueId')
  @ApiOperation({ summary: 'Update an organizer venue' })
  updateVenue(
    @CurrentUser() user: AuthUser,
    @Param('organizerId', ParseUUIDPipe) organizerId: string,
    @Param('venueId', ParseUUIDPipe) venueId: string,
    @Body() dto: UpsertVenueDto,
  ) {
    return this.organizers.updateVenue(user, organizerId, venueId, dto);
  }
}
