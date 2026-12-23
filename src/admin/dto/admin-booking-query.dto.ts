import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsOptional, IsUUID } from 'class-validator';
import { DateRangeQueryDto } from '../../common/dto/date-range-query.dto.js';

export class AdminBookingQueryDto extends DateRangeQueryDto {
  @ApiPropertyOptional({
    enum: [
      'PENDING',
      'RESERVED',
      'PAYMENT_PENDING',
      'CONFIRMED',
      'EXPIRED',
      'PAYMENT_FAILED',
      'CANCELLED',
      'REFUNDED',
    ],
  })
  @IsOptional()
  @IsIn([
    'PENDING',
    'RESERVED',
    'PAYMENT_PENDING',
    'CONFIRMED',
    'EXPIRED',
    'PAYMENT_FAILED',
    'CANCELLED',
    'REFUNDED',
  ])
  status?:
    | 'PENDING'
    | 'RESERVED'
    | 'PAYMENT_PENDING'
    | 'CONFIRMED'
    | 'EXPIRED'
    | 'PAYMENT_FAILED'
    | 'CANCELLED'
    | 'REFUNDED';

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  eventId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  organizerId?: string;
}
