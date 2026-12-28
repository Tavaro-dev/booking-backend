import { Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsEmail, IsIn, IsInt, IsISO8601, IsOptional, IsString, IsUUID, Matches, Max, MaxLength, Min, MinLength, ValidateIf } from 'class-validator';
import { Trim } from '../../common/trim.js';

const DAY = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;

class PageDto {
  @IsOptional()
  @IsString()
  @MaxLength(100)
  q: string = '';

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(1_000_000)
  page: number = 0;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(500)
  per: number = 10;
}

export class BookingPageDto extends PageDto {
  @IsOptional()
  @IsIn(['paid', 'refund_due', 'refunded', 'cancelled', 'unfinished', 'asked'])
  status?: 'paid' | 'refund_due' | 'refunded' | 'cancelled' | 'unfinished' | 'asked';

  /** One date of the event. */
  @IsOptional()
  @IsISO8601()
  at?: string;

  @IsOptional()
  @IsIn(['date', 'newest'])
  order: 'date' | 'newest' = 'newest';
}

export class CustomerPageDto extends PageDto {
  @IsOptional()
  @IsIn(['back', 'once', 'quiet', 'none'])
  group?: 'back' | 'once' | 'quiet' | 'none';

  @IsOptional()
  @IsIn(['spent', 'last', 'often', 'name'])
  sort: 'spent' | 'last' | 'often' | 'name' = 'spent';

  /** Booked this event. */
  @IsOptional()
  @IsString()
  @MaxLength(200)
  event?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  city?: string;

  /** Spent at least this many rupees. */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(100_000_000)
  min?: number;

  /** Booked something on or after this day, India time. */
  @IsOptional()
  @Matches(DAY)
  @IsISO8601({ strict: true })
  from?: string;

  @IsOptional()
  @Matches(DAY)
  @IsISO8601({ strict: true })
  to?: string;

  @IsOptional()
  @IsString()
  @MaxLength(30)
  label?: string;

  /** came: was let in at an event. missed: booked one and didn't come. offer: used an offer or code. news: asked for news and offers. */
  @IsOptional()
  @IsIn(['came', 'missed', 'offer', 'news'])
  habit?: 'came' | 'missed' | 'offer' | 'news';
}

export class CustomerLabelsDto {
  @IsArray()
  @ArrayMaxSize(10)
  @IsString({ each: true })
  @MaxLength(30, { each: true })
  labels: string[];
}

export class ReportDto {
  @Matches(DAY)
  @IsISO8601({ strict: true })
  from: string;

  @Matches(DAY)
  @IsISO8601({ strict: true })
  to: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  event?: string;
}

export class WaitlistJoinDto {
  @IsUUID()
  slotId: string;

  @IsUUID()
  ticketTypeId: string;

  @IsInt()
  @Min(1)
  @Max(10)
  count: number;

  @Trim()
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  name: string;

  @IsEmail()
  @MaxLength(100)
  email: string;

  @ValidateIf((dto: WaitlistJoinDto) => !!dto.phone)
  @Matches(/^\+?[\d\s().-]{7,20}$/)
  phone: string = '';
}

export class DraftDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  version?: number;

  @IsString()
  @MaxLength(2_000_000)
  data: string;

  @IsOptional()
  @IsString()
  @MaxLength(4_000_000)
  cover?: string;
}
