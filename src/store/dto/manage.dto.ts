import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsEmail,
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';
import { POWERS, type Power } from '../access.js';
import { Trim } from '../../common/trim.js';

export class ManageEventDto {
  @ApiProperty({ required: false, description: 'The event as it was when the form was opened' })
  @IsOptional()
  @IsString()
  @MaxLength(60)
  version?: string;

  @ApiProperty()
  @Trim()
  @IsString()
  @MinLength(1)
  @MaxLength(120)
  title: string;

  @ApiProperty()
  @Trim()
  @IsString()
  @MinLength(1)
  @MaxLength(60)
  category: string;

  @ApiProperty()
  @Trim()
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
  @Trim()
  @IsString()
  @MinLength(1)
  @MaxLength(300)
  description: string;

  @ApiProperty()
  @Trim()
  @IsString()
  @MinLength(1)
  @MaxLength(5000)
  about: string;

  @ApiProperty()
  @Trim()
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
  @Trim()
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
  @Max(100_000)
  quantity?: number | null;

  @ApiPropertyOptional()
  @IsOptional()
  @IsObject()
  rules?: Record<string, unknown>;
}

export class ManageQuestionDto {
  @ApiProperty()
  @IsString()
  @MinLength(1)
  @MaxLength(40)
  id: string;

  @ApiProperty()
  @IsString()
  @Matches(/\S/)
  @MaxLength(300)
  text: string;

  @ApiProperty()
  @IsIn(['short', 'long', 'one', 'many', 'yesno', 'number', 'date', 'agree'])
  kind: string;

  @ApiProperty()
  @IsArray()
  @ArrayMaxSize(50)
  @IsString({ each: true })
  @MaxLength(200, { each: true })
  choices: string[];

  @ApiProperty()
  @IsBoolean()
  required: boolean;

  @ApiProperty({ enum: ['before', 'after'] })
  @IsIn(['before', 'after'])
  when: 'before' | 'after';

  /** Ticket keys. Null asks everyone. */
  @ApiPropertyOptional({ type: [String], nullable: true })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @IsString({ each: true })
  to?: string[] | null;
}

export class ManageNoteDto {
  @ApiProperty()
  @IsString()
  @MaxLength(2000)
  note: string;
}

export class ManageFormDto {
  @ApiProperty({ type: [ManageQuestionDto] })
  @IsArray()
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => ManageQuestionDto)
  questions: ManageQuestionDto[];

  @ApiProperty()
  @IsBoolean()
  each: boolean;

  @ApiProperty()
  @IsBoolean()
  canEdit: boolean;

  @ApiProperty()
  @IsInt()
  @Min(5)
  @Max(60)
  minutes: number;

  @ApiProperty()
  @IsString()
  @MaxLength(1000)
  formNote: string;
}

export class StaffCreateDto {
  @ApiProperty()
  @Trim()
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

export class StaffPowersDto {
  @ApiProperty({ enum: Object.keys(POWERS), isArray: true })
  @IsArray()
  @IsIn(Object.keys(POWERS), { each: true })
  blocked: Power[];
}

export class StaffActiveDto {
  @ApiProperty()
  @IsBoolean()
  active: boolean;
}
