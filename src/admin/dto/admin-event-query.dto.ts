import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsOptional, IsUUID } from 'class-validator';
import { DateRangeQueryDto } from '../../common/dto/date-range-query.dto.js';

export class AdminEventQueryDto extends DateRangeQueryDto {
  @ApiPropertyOptional({
    enum: ['DRAFT', 'PUBLISHED', 'UNPUBLISHED', 'CANCELLED', 'COMPLETED'],
  })
  @IsOptional()
  @IsIn(['DRAFT', 'PUBLISHED', 'UNPUBLISHED', 'CANCELLED', 'COMPLETED'])
  status?: 'DRAFT' | 'PUBLISHED' | 'UNPUBLISHED' | 'CANCELLED' | 'COMPLETED';

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  organizerId?: string;
}
