import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsDateString,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

export class CreateTicketTypeDto {
  @ApiProperty()
  @IsString()
  @MinLength(1)
  @MaxLength(80)
  name: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(500)
  description?: string;

  @ApiProperty({ description: 'Price in minor units, for example 149900 = ₹1,499.00' })
  @Type(() => Number)
  @IsInt()
  @Min(0)
  priceMinor: number;

  @ApiProperty()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  totalQuantity: number;

  @ApiPropertyOptional({ default: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  minPerOrder?: number;

  @ApiPropertyOptional({ default: 10 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(50)
  maxPerOrder?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsDateString()
  salesStartAt?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsDateString()
  salesEndAt?: string;
}
