import {
  Body,
  Controller,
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
import { Roles } from '../auth/decorators/roles.decorator.js';
import type { AuthUser } from '../auth/types/auth-user.js';
import { DateRangeQueryDto } from '../common/dto/date-range-query.dto.js';
import { PaginationQueryDto } from '../common/dto/pagination-query.dto.js';
import { CreateRefundDto } from '../payments/dto/create-refund.dto.js';
import { PaymentsService } from '../payments/payments.service.js';
import { AdminService } from './admin.service.js';
import { AdminBookingQueryDto } from './dto/admin-booking-query.dto.js';
import { AdminEventQueryDto } from './dto/admin-event-query.dto.js';
import { AdminOrganizerQueryDto } from './dto/admin-organizer-query.dto.js';
import { AdminRefundQueryDto } from './dto/admin-refund-query.dto.js';
import { AdminUserQueryDto } from './dto/admin-user-query.dto.js';
import { UpdateOrganizerStatusDto } from './dto/update-organizer-status.dto.js';
import { UpdateUserStatusDto } from './dto/update-user-status.dto.js';

@ApiTags('admin')
@ApiBearerAuth()
@Roles('ADMIN', 'SUPER_ADMIN')
@Controller({ path: 'admin', version: '1' })
export class AdminController {
  constructor(
    private readonly admin: AdminService,
    private readonly payments: PaymentsService,
  ) {}

  @Get('dashboard')
  @ApiOperation({ summary: 'Cached platform dashboard summary' })
  dashboard() {
    return this.admin.dashboard();
  }

  @Get('users')
  @ApiOperation({ summary: 'Paginated user management list' })
  listUsers(@Query() query: AdminUserQueryDto) {
    return this.admin.listUsers(query);
  }

  @Get('users/:userId')
  @ApiOperation({ summary: 'Get one user for administration' })
  getUser(@Param('userId', ParseUUIDPipe) userId: string) {
    return this.admin.getUser(userId);
  }

  @Patch('users/:userId')
  @ApiOperation({ summary: 'Activate or deactivate a user' })
  updateUser(
    @CurrentUser() actor: AuthUser,
    @Param('userId', ParseUUIDPipe) userId: string,
    @Body() dto: UpdateUserStatusDto,
  ) {
    return this.admin.updateUserStatus(actor, userId, dto);
  }

  @Get('organizers')
  @ApiOperation({ summary: 'Paginated organizer management list' })
  listOrganizers(@Query() query: AdminOrganizerQueryDto) {
    return this.admin.listOrganizers(query);
  }

  @Get('organizers/:organizerId')
  @ApiOperation({ summary: 'Get one organizer for administration' })
  getOrganizer(@Param('organizerId', ParseUUIDPipe) organizerId: string) {
    return this.admin.getOrganizer(organizerId);
  }

  @Patch('organizers/:organizerId')
  @ApiOperation({ summary: 'Activate or suspend an organizer' })
  updateOrganizer(
    @CurrentUser() actor: AuthUser,
    @Param('organizerId', ParseUUIDPipe) organizerId: string,
    @Body() dto: UpdateOrganizerStatusDto,
  ) {
    return this.admin.updateOrganizerStatus(actor, organizerId, dto);
  }

  @Get('events')
  @ApiOperation({ summary: 'Paginated event moderation list' })
  listEvents(@Query() query: AdminEventQueryDto) {
    return this.admin.listEvents(query);
  }

  @Post('events/:eventId/unpublish')
  @HttpCode(200)
  @ApiOperation({ summary: 'Unpublish an event' })
  unpublish(
    @CurrentUser() actor: AuthUser,
    @Param('eventId', ParseUUIDPipe) eventId: string,
  ) {
    return this.admin.unpublishEvent(actor, eventId);
  }

  @Post('events/:eventId/cancel')
  @HttpCode(200)
  @ApiOperation({ summary: 'Cancel an event' })
  cancelEvent(
    @CurrentUser() actor: AuthUser,
    @Param('eventId', ParseUUIDPipe) eventId: string,
  ) {
    return this.admin.cancelEvent(actor, eventId);
  }

  @Get('bookings')
  @ApiOperation({ summary: 'Paginated booking management list' })
  listBookings(@Query() query: AdminBookingQueryDto) {
    return this.admin.listBookings(query);
  }

  @Get('bookings/:bookingId')
  @ApiOperation({ summary: 'Get one booking without customer contact details' })
  getBooking(@Param('bookingId', ParseUUIDPipe) bookingId: string) {
    return this.admin.getBooking(bookingId);
  }

  @Post('bookings/:bookingId/refunds')
  @ApiOperation({ summary: 'Issue a refund as a platform admin' })
  async refund(
    @CurrentUser() actor: AuthUser,
    @Param('bookingId', ParseUUIDPipe) bookingId: string,
    @Body() dto: CreateRefundDto,
  ) {
    const refund = await this.payments.refundBookingAsAdmin(bookingId, dto);
    await this.admin.auditRefund(actor, bookingId, refund.id);
    return refund;
  }

  @Get('refunds')
  @ApiOperation({ summary: 'Paginated refund management list' })
  listRefunds(@Query() query: AdminRefundQueryDto) {
    return this.admin.listRefunds(query);
  }

  @Get('refunds/:refundId')
  @ApiOperation({ summary: 'Get one refund' })
  getRefund(@Param('refundId', ParseUUIDPipe) refundId: string) {
    return this.admin.getRefund(refundId);
  }

  @Get('reports/commission')
  @ApiOperation({ summary: 'Paginated platform commission report' })
  commission(@Query() query: DateRangeQueryDto) {
    return this.admin.commissionReport(query);
  }

  @Get('analytics/revenue')
  @ApiOperation({ summary: 'Revenue analytics for a date range' })
  revenue(@Query() query: DateRangeQueryDto) {
    return this.admin.revenueAnalytics(query);
  }

  @Get('analytics/bookings')
  @ApiOperation({ summary: 'Booking analytics for a date range' })
  bookings(@Query() query: DateRangeQueryDto) {
    return this.admin.bookingAnalytics(query);
  }

  @Get('audit-logs')
  @ApiOperation({ summary: 'Paginated administrative audit log' })
  auditLogs(@Query() query: PaginationQueryDto) {
    return this.admin.listAuditLogs(query);
  }
}
