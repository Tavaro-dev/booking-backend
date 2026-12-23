import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsString, MinLength } from 'class-validator';

export class RefreshDto {
  @ApiPropertyOptional({
    description: 'Refresh token. Optional when the httpOnly cookie is present.',
  })
  @IsOptional()
  @IsString()
  @MinLength(20)
  refreshToken?: string;
}
