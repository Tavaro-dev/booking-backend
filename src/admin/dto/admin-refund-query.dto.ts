import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsOptional, IsUUID } from 'class-validator';
import { DateRangeQueryDto } from '../../common/dto/date-range-query.dto.js';

export class AdminRefundQueryDto extends DateRangeQueryDto {
  @ApiPropertyOptional({
    enum: ['PENDING', 'PROCESSING', 'PROCESSED', 'FAILED'],
  })
  @IsOptional()
  @IsIn(['PENDING', 'PROCESSING', 'PROCESSED', 'FAILED'])
  status?: 'PENDING' | 'PROCESSING' | 'PROCESSED' | 'FAILED';

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  bookingId?: string;
}
