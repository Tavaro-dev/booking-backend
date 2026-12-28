import { ApiProperty } from '@nestjs/swagger';
import { IsString, Matches, MaxLength, MinLength } from 'class-validator';
import { NOT_JUST_SPACES, PASSWORD_MIN_LENGTH } from '../auth.constants.js';

export class ChangePasswordDto {
  @ApiProperty()
  @IsString()
  @MinLength(1)
  currentPassword: string;

  @ApiProperty({ minLength: PASSWORD_MIN_LENGTH })
  @IsString()
  @MinLength(PASSWORD_MIN_LENGTH)
  @Matches(NOT_JUST_SPACES, { message: 'Use letters, numbers or signs in your password, not only spaces.' })
  @MaxLength(128)
  newPassword: string;
}
