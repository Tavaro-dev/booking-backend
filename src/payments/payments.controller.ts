import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  type RawBodyRequest,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { SkipThrottle, Throttle } from '@nestjs/throttler';
import { paymentVerifyThrottleLimit } from '../common/http/throttle.constants.js';
import type { Request } from 'express';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { Public } from '../auth/decorators/public.decorator.js';
import type { AuthUser } from '../auth/types/auth-user.js';
import { CreateRefundDto } from './dto/create-refund.dto.js';
import { VerifyPaymentDto } from './dto/verify-payment.dto.js';
import { PaymentsService } from './payments.service.js';

@ApiTags('payments')
@Controller({ version: '1' })
export class PaymentsController {
  constructor(private readonly payments: PaymentsService) {}

  @Post('bookings/:bookingId/payments')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Create a Razorpay order for a reserved booking' })
  createOrder(
    @CurrentUser() user: AuthUser,
    @Param('bookingId', ParseUUIDPipe) bookingId: string,
  ) {
    return this.payments.createOrder(user, bookingId);
  }

  @Get('bookings/:bookingId/payments')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Payment history for a booking' })
  list(
    @CurrentUser() user: AuthUser,
    @Param('bookingId', ParseUUIDPipe) bookingId: string,
  ) {
    return this.payments.listForBooking(user, bookingId);
  }

  @Post('payments/verify')
  @Throttle({
    default: {
      limit: () => paymentVerifyThrottleLimit(),
      ttl: 60_000,
    },
  })
  @HttpCode(200)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Verify a Razorpay checkout signature and capture payment',
  })
  verify(@CurrentUser() user: AuthUser, @Body() dto: VerifyPaymentDto) {
    return this.payments.verifyCheckout(user, dto);
  }

  @Get('payments/:paymentId')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get one payment' })
  get(
    @CurrentUser() user: AuthUser,
    @Param('paymentId', ParseUUIDPipe) paymentId: string,
  ) {
    return this.payments.getPayment(user, paymentId);
  }

  @Get('bookings/:bookingId/refunds')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Refund history for a booking' })
  listRefunds(
    @CurrentUser() user: AuthUser,
    @Param('bookingId', ParseUUIDPipe) bookingId: string,
  ) {
    return this.payments.listRefunds(user, bookingId);
  }

  @Post('bookings/:bookingId/refunds')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Initiate a full or partial refund for a confirmed booking' })
  refund(
    @CurrentUser() user: AuthUser,
    @Param('bookingId', ParseUUIDPipe) bookingId: string,
    @Body() dto: CreateRefundDto,
  ) {
    return this.payments.refundBooking(user, bookingId, dto);
  }

  @Post('payments/webhooks/razorpay')
  @Public()
  @SkipThrottle()
  @HttpCode(200)
  @ApiOperation({ summary: 'Razorpay webhook receiver' })
  webhook(
    @Req() req: RawBodyRequest<Request>,
    @Headers('x-razorpay-signature') signature: string | undefined,
    @Headers('x-razorpay-event-id') eventId: string | undefined,
  ) {
    return this.payments.handleWebhook({
      rawBody: req.rawBody,
      signature,
      eventId,
    });
  }
}
