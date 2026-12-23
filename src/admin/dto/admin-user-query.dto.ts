import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsOptional, IsString, MaxLength } from 'class-validator';
import { DateRangeQueryDto } from '../../common/dto/date-range-query.dto.js';

export class AdminUserQueryDto extends DateRangeQueryDto {
  @ApiPropertyOptional({ enum: ['PENDING_VERIFICATION', 'ACTIVE', 'DEACTIVATED'] })
  @IsOptional()
  @IsIn(['PENDING_VERIFICATION', 'ACTIVE', 'DEACTIVATED'])
  status?: 'PENDING_VERIFICATION' | 'ACTIVE' | 'DEACTIVATED';

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(120)
  q?: string;
}
