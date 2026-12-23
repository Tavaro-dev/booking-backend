import { ApiProperty } from '@nestjs/swagger';
import { IsISO8601 } from 'class-validator';

export class CreateSettlementDto {
  @ApiProperty()
  @IsISO8601()
  periodStart: string;

  @ApiProperty()
  @IsISO8601()
  periodEnd: string;
}
