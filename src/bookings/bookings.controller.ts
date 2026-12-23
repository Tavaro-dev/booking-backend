import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiHeader,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { bookingThrottleLimit } from '../common/http/throttle.constants.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import type { AuthUser } from '../auth/types/auth-user.js';
import { PaginationQueryDto } from '../common/dto/pagination-query.dto.js';
import { BookingsService } from './bookings.service.js';
import { CreateBookingDto } from './dto/create-booking.dto.js';

@ApiTags('bookings')
@ApiBearerAuth()
@Controller({ path: 'bookings', version: '1' })
export class BookingsController {
  constructor(private readonly bookings: BookingsService) {}

  @Post()
  @Throttle({
    default: {
      limit: () => bookingThrottleLimit(),
      ttl: 60_000,
    },
  })
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  @ApiOperation({ summary: 'Reserve tickets and create a booking' })
  create(
    @CurrentUser() user: AuthUser,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body() dto: CreateBookingDto,
  ) {
    return this.bookings.create(user, dto, idempotencyKey);
  }

  @Get()
  @ApiOperation({ summary: 'List the signed-in user bookings' })
  list(@CurrentUser() user: AuthUser, @Query() query: PaginationQueryDto) {
    return this.bookings.listMine(user, query);
  }

  @Get(':bookingId')
  @ApiOperation({ summary: 'Get one of the signed-in user bookings' })
  get(
    @CurrentUser() user: AuthUser,
    @Param('bookingId', ParseUUIDPipe) bookingId: string,
  ) {
    return this.bookings.getMine(user, bookingId);
  }

  @Post(':bookingId/cancel')
  @HttpCode(200)
  @ApiOperation({ summary: 'Cancel a held booking and release inventory' })
  cancel(
    @CurrentUser() user: AuthUser,
    @Param('bookingId', ParseUUIDPipe) bookingId: string,
  ) {
    return this.bookings.cancel(user, bookingId);
  }
}
