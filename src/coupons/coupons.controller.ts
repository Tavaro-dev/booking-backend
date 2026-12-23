import {
  Body,
  Controller,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import type { AuthUser } from '../auth/types/auth-user.js';
import { CouponsService } from './coupons.service.js';
import { CreateCouponDto } from './dto/create-coupon.dto.js';
import { ValidateCouponDto } from './dto/validate-coupon.dto.js';

@ApiTags('coupons')
@ApiBearerAuth()
@Controller({ version: '1' })
export class CouponsController {
  constructor(private readonly coupons: CouponsService) {}

  @Post('coupons/validate')
  @HttpCode(200)
  @ApiOperation({ summary: 'Validate a coupon against an order before booking' })
  validate(@CurrentUser() user: AuthUser, @Body() dto: ValidateCouponDto) {
    return this.coupons.validate(user, dto);
  }

  @Post('organizers/:organizerId/coupons')
  @ApiOperation({ summary: 'Create an organizer coupon' })
  create(
    @CurrentUser() user: AuthUser,
    @Param('organizerId', ParseUUIDPipe) organizerId: string,
    @Body() dto: CreateCouponDto,
  ) {
    return this.coupons.create(user, organizerId, dto);
  }
}
