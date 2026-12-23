import { Controller, Get, Param, ParseUUIDPipe, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import type { AuthUser } from '../auth/types/auth-user.js';
import { AttendanceQueryDto } from './dto/attendance-query.dto.js';
import { SalesQueryDto } from './dto/sales-query.dto.js';
import { ReportsService } from './reports.service.js';

@ApiTags('reports')
@ApiBearerAuth()
@Controller({
  path: 'organizers/:organizerId/reports',
  version: '1',
})
export class ReportsController {
  constructor(private readonly reports: ReportsService) {}

  @Get('sales')
  @ApiOperation({ summary: 'Organizer sales and earnings report' })
  sales(
    @CurrentUser() user: AuthUser,
    @Param('organizerId', ParseUUIDPipe) organizerId: string,
    @Query() query: SalesQueryDto,
  ) {
    return this.reports.sales(user, organizerId, query);
  }

  @Get('attendance')
  @ApiOperation({ summary: 'Organizer event attendance report' })
  attendance(
    @CurrentUser() user: AuthUser,
    @Param('organizerId', ParseUUIDPipe) organizerId: string,
    @Query() query: AttendanceQueryDto,
  ) {
    return this.reports.attendance(user, organizerId, query);
  }
}
