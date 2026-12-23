import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsOptional } from 'class-validator';

export class UpdateMemberDto {
  @ApiPropertyOptional({ enum: ['STAFF', 'GATE'] })
  @IsOptional()
  @IsIn(['STAFF', 'GATE'])
  role?: 'STAFF' | 'GATE';
}
