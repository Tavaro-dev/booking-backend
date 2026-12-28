import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsEmail,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';
import { Trim } from '../../common/trim.js';
import { PHONE } from '../checks.js';

export class GuestOrderItemDto {
  @ApiProperty()
  @IsUUID()
  ticketTypeId: string;

  @ApiProperty()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(10)
  count: number;

  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(100_000_000)
  amount?: number;
}

export class GuestExtraDto {
  @ApiProperty()
  @IsString()
  @MaxLength(40)
  id: string;

  @ApiProperty()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(10)
  count: number;

  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(100_000_000)
  amount?: number;
}

export class GuestAnswerDto {
  @ApiProperty()
  @IsString()
  @MaxLength(40)
  id: string;

  @ApiProperty()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(10)
  n: number;

  @ApiProperty()
  @Trim()
  @IsString()
  @MaxLength(1000)
  value: string;
}

export class GuestBuyerDto {
  @ApiProperty()
  @Trim()
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  name: string;

  @ApiProperty()
  @Trim()
  @IsEmail()
  @MaxLength(100)
  email: string;

  @ApiProperty()
  @Trim()
  @IsString()
  @MaxLength(50)
  @Matches(PHONE, { message: 'Please enter a valid phone number' })
  phone: string;

  @ApiProperty()
  @Trim()
  @IsString()
  @MinLength(1)
  @MaxLength(300)
  address: string;

  @ApiProperty()
  @Trim()
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  city: string;

  @ApiProperty()
  @Trim()
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  state: string;

  @ApiProperty()
  @Trim()
  @IsString()
  @Matches(/^[1-9][0-9]{5}$/)
  postal: string;

  /** They ticked the box for news and offers. Left out: they weren't asked. */
  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  news?: boolean;
}

export class GuestOrderDto {
  @ApiProperty()
  @IsUUID()
  slotId: string;

  @ApiProperty({ type: [GuestOrderItemDto] })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(10)
  @ValidateNested({ each: true })
  @Type(() => GuestOrderItemDto)
  items: GuestOrderItemDto[];

  @ApiProperty({ type: GuestBuyerDto })
  @ValidateNested()
  @Type(() => GuestBuyerDto)
  buyer: GuestBuyerDto;

  @ApiPropertyOptional({ type: [GuestExtraDto] })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(70)
  @ValidateNested({ each: true })
  @Type(() => GuestExtraDto)
  extras?: GuestExtraDto[];

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(60)
  code?: string;

  @ApiPropertyOptional({ type: [GuestAnswerDto] })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(500)
  @ValidateNested({ each: true })
  @Type(() => GuestAnswerDto)
  answers?: GuestAnswerDto[];
}

export class GuestPayVerifyDto {
  @ApiProperty()
  @IsString()
  @MinLength(1)
  razorpay_order_id: string;

  @ApiProperty()
  @IsString()
  @MinLength(1)
  razorpay_payment_id: string;

  @ApiProperty()
  @IsString()
  @MinLength(1)
  razorpay_signature: string;
}

export class GuestAnswersDto {
  @ApiProperty({ type: [GuestAnswerDto] })
  @IsArray()
  @ArrayMaxSize(500)
  @ValidateNested({ each: true })
  @Type(() => GuestAnswerDto)
  answers: GuestAnswerDto[];
}

export class GuestRefundDto {
  /** Why, in their own words. */
  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  note: string = '';
}

export class EventPasswordDto {
  @ApiProperty()
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  password: string;
}

export class EventCodeDto {
  @ApiProperty()
  @IsString()
  @MinLength(1)
  @MaxLength(60)
  code: string;
}

export class GateScanDto {
  @ApiProperty()
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  code: string;
}

export class GateSearchDto {
  @ApiProperty()
  @IsString()
  @MaxLength(100)
  search: string;
}

export class GateArrivalsDto {
  @ApiProperty({ type: [String] })
  @IsArray()
  @ArrayMaxSize(200)
  @IsString({ each: true })
  @MaxLength(80, { each: true })
  tickets: string[];

  @ApiProperty()
  @IsBoolean()
  arrived: boolean;
}
