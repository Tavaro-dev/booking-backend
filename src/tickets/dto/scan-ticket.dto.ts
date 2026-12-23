import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsString, IsUUID, MinLength } from 'class-validator';

export class ScanTicketDto {
  @ApiProperty({
    description: 'Opaque QR token. Do not send personal data in this field.',
  })
  @IsString()
  @MinLength(16)
  token: string;

  @ApiProperty()
  @IsUUID()
  eventId: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  notes?: string;
}
