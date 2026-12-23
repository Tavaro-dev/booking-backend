import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsBoolean, ValidateIf } from 'class-validator';

export class StatusQueryDto {
  @ApiPropertyOptional({
    description: 'When true, include the current environment name.',
  })
  @ValidateIf((_, value) => value !== undefined)
  @Transform(({ value }) => {
    if (value === true || value === 'true') return true;
    if (value === false || value === 'false') return false;
    return value;
  })
  @IsBoolean()
  verbose?: boolean;
}
