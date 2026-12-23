import { ApiProperty } from '@nestjs/swagger';
import { IsIn } from 'class-validator';

export class UpdateUserStatusDto {
  @ApiProperty({ enum: ['ACTIVE', 'DEACTIVATED'] })
  @IsIn(['ACTIVE', 'DEACTIVATED'])
  status: 'ACTIVE' | 'DEACTIVATED';
}
