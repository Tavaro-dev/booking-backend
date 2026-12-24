import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsEmail,
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

export class ManageEventDto {
  @ApiProperty()
  @IsString()
  @MinLength(1)
  @MaxLength(120)
  title: string;

  @ApiProperty()
  @IsString()
  @MinLength(1)
  @MaxLength(60)
  category: string;

  @ApiProperty()
  @IsString()
  @MinLength(1)
  @MaxLength(120)
  venue: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(60)
  duration?: string;

  @ApiProperty()
  @IsString()
  @MinLength(1)
  @MaxLength(300)
  description: string;

  @ApiProperty()
  @IsString()
  @MinLength(1)
  @MaxLength(5000)
  about: string;

  @ApiProperty()
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  imageAlt: string;
}

export class ManageSlotDto {
  @ApiProperty()
  @IsString()
  startsAt: string;

  @ApiProperty()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100_000)
  capacity: number;
}

export class ManageCapacityDto {
  @ApiProperty()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100_000)
  capacity: number;
}

export class ManageTicketDto {
  @ApiProperty()
  @IsString()
  @MinLength(1)
  @MaxLength(80)
  name: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(200)
  description?: string;

  @ApiProperty()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  price: number;

  @ApiProperty()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(20)
  admits: number;

  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  quantity?: number | null;

  @ApiPropertyOptional()
  @IsOptional()
  @IsObject()
  rules?: Record<string, unknown>;
}

export class StaffCreateDto {
  @ApiProperty()
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  name: string;

  @ApiProperty()
  @IsEmail()
  email: string;

  @ApiProperty({ enum: ['admin', 'organizer', 'gate'] })
  @IsIn(['admin', 'organizer', 'gate'])
  role: 'admin' | 'organizer' | 'gate';
}

export class StaffActiveDto {
  @ApiProperty()
  @IsBoolean()
  active: boolean;
}
