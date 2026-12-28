import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  Res,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  ApiBearerAuth,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import {
  authThrottleLimit,
  authThrottleTtlMs,
  REFRESH_COOKIE,
} from './auth.constants.js';
import { AuthService } from './auth.service.js';
import { CurrentUser } from './decorators/current-user.decorator.js';
import { Public } from './decorators/public.decorator.js';
import { ChangePasswordDto } from './dto/change-password.dto.js';
import { DeactivateAccountDto } from './dto/deactivate-account.dto.js';
import { EmailDto } from './dto/email.dto.js';
import { LoginCodeDto, LoginDto } from './dto/login.dto.js';
import { RefreshDto } from './dto/refresh.dto.js';
import { RegisterDto } from './dto/register.dto.js';
import { ResetPasswordDto } from './dto/reset-password.dto.js';
import { TokenDto } from './dto/token.dto.js';
import { TokenService } from './token.service.js';
import type { AuthUser } from './types/auth-user.js';
import { BffGuard } from '../store/bff.guard.js';

type CookieRequest = Request & { cookies?: Record<string, string> };

@ApiTags('auth')
@UseGuards(BffGuard)
@Controller({ path: 'auth', version: '1' })
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly config: ConfigService,
    private readonly tokens: TokenService,
  ) {}

  @Public()
  @Throttle({
    default: {
      limit: () => authThrottleLimit(),
      ttl: () => authThrottleTtlMs(),
    },
  })
  @Post('register')
  @ApiOperation({ summary: 'Register a customer account' })
  register(@Body() dto: RegisterDto) {
    return this.auth.register(dto);
  }

  @Public()
  @HttpCode(200)
  @Post('verify-email')
  @ApiOperation({ summary: 'Verify an email address with a one-time token' })
  verifyEmail(@Body() dto: TokenDto) {
    return this.auth.verifyEmail(dto.token);
  }

  @Public()
  @HttpCode(200)
  @Throttle({
    default: {
      limit: () => authThrottleLimit(),
      ttl: () => authThrottleTtlMs(),
    },
  })
  @Post('resend-verification')
  @ApiOperation({ summary: 'Resend an email verification message' })
  resendVerification(@Body() dto: EmailDto) {
    return this.auth.resendVerification(dto.email);
  }

  @Public()
  @HttpCode(200)
  @Throttle({
    default: {
      limit: () => authThrottleLimit(),
      ttl: () => authThrottleTtlMs(),
    },
  })
  @Post('login')
  @ApiOperation({ summary: 'Sign in with email and password' })
  @ApiOkResponse({ description: 'Access and refresh tokens' })
  async login(
    @Body() dto: LoginDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    const result = await this.auth.login(dto, this.metadata(request));
    if ('refreshToken' in result) {
      this.setRefreshCookie(response, result.refreshToken);
    }
    return result;
  }

  @Public()
  @HttpCode(200)
  @Throttle({
    default: {
      limit: () => authThrottleLimit(),
      ttl: () => authThrottleTtlMs(),
    },
  })
  @Post('login/code')
  @ApiOperation({ summary: 'Finish signing in with the emailed code' })
  async loginCode(
    @Body() dto: LoginCodeDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    const result = await this.auth.loginCode(dto, this.metadata(request));
    this.setRefreshCookie(response, result.refreshToken);
    return result;
  }

  @Public()
  @HttpCode(200)
  @Post('refresh')
  @ApiOperation({ summary: 'Rotate a refresh token' })
  async refresh(
    @Body() dto: RefreshDto,
    @Req() request: CookieRequest,
    @Res({ passthrough: true }) response: Response,
  ) {
    const refreshToken = this.readRefreshToken(dto.refreshToken, request);
    if (!refreshToken) {
      throw new UnauthorizedException('Invalid or expired token');
    }
    const result = await this.auth.refresh(refreshToken);
    this.setRefreshCookie(response, result.refreshToken);
    return result;
  }

  @Public()
  @HttpCode(200)
  @Post('logout')
  @ApiOperation({
    summary: 'Revoke the current refresh session using a bearer or refresh token',
  })
  async logout(
    @Body() dto: RefreshDto,
    @Req() request: CookieRequest,
    @Res({ passthrough: true }) response: Response,
  ) {
    const refreshToken = dto.refreshToken ?? request.cookies?.[REFRESH_COOKIE];
    let sessionId: string | undefined;
    const header = request.header('authorization');
    if (!refreshToken && header?.startsWith('Bearer ')) {
      try {
        const claims = await this.tokens.verifyAccessToken(header.slice(7).trim());
        sessionId = claims.sid;
      } catch {
        sessionId = undefined;
      }
    }
    const result = await this.auth.logout({ refreshToken, sessionId });
    this.clearRefreshCookie(response);
    return result;
  }

  @ApiBearerAuth()
  @HttpCode(200)
  @Post('logout-all')
  @ApiOperation({ summary: 'Revoke every session for the signed-in user' })
  async logoutAll(
    @CurrentUser() user: AuthUser,
    @Res({ passthrough: true }) response: Response,
  ) {
    const result = await this.auth.logoutAll(user.id);
    this.clearRefreshCookie(response);
    return result;
  }

  @Public()
  @HttpCode(200)
  @Throttle({
    default: {
      limit: () => authThrottleLimit(),
      ttl: () => authThrottleTtlMs(),
    },
  })
  @Post('forgot-password')
  @ApiOperation({ summary: 'Request a password reset message' })
  forgotPassword(@Body() dto: EmailDto) {
    return this.auth.forgotPassword(dto.email);
  }

  @Public()
  @HttpCode(200)
  @Throttle({
    default: {
      limit: () => authThrottleLimit(),
      ttl: () => authThrottleTtlMs(),
    },
  })
  @Post('reset-password')
  @ApiOperation({ summary: 'Reset a password with a one-time token' })
  async resetPassword(
    @Body() dto: ResetPasswordDto,
    @Res({ passthrough: true }) response: Response,
  ) {
    const result = await this.auth.resetPassword(dto);
    this.clearRefreshCookie(response);
    return result;
  }

  @ApiBearerAuth()
  @Get('me')
  @ApiOperation({ summary: 'Return the signed-in user' })
  me(@CurrentUser() user: AuthUser) {
    return this.auth.me(user);
  }

  @ApiBearerAuth()
  @Get('sessions')
  @ApiOperation({ summary: 'List active sessions for the signed-in user' })
  sessions(@CurrentUser() user: AuthUser) {
    return this.auth.listSessions(user);
  }

  @ApiBearerAuth()
  @Delete('sessions/:sessionId')
  @ApiOperation({ summary: 'Revoke one of the signed-in user sessions' })
  revokeSession(
    @CurrentUser() user: AuthUser,
    @Param('sessionId', ParseUUIDPipe) sessionId: string,
  ) {
    return this.auth.revokeSession(user, sessionId);
  }

  @ApiBearerAuth()
  @HttpCode(200)
  @Post('change-password')
  @ApiOperation({ summary: 'Change the signed-in user password' })
  async changePassword(
    @CurrentUser() user: AuthUser,
    @Body() dto: ChangePasswordDto,
    @Res({ passthrough: true }) response: Response,
  ) {
    const result = await this.auth.changePassword(user, dto);
    this.clearRefreshCookie(response);
    return result;
  }

  @ApiBearerAuth()
  @HttpCode(200)
  @Post('deactivate')
  @ApiOperation({ summary: 'Deactivate the signed-in account' })
  async deactivate(
    @CurrentUser() user: AuthUser,
    @Body() dto: DeactivateAccountDto,
    @Res({ passthrough: true }) response: Response,
  ) {
    const result = await this.auth.deactivate(user, dto);
    this.clearRefreshCookie(response);
    return result;
  }

  private metadata(request: Request) {
    return {
      userAgent: request.header('user-agent') ?? undefined,
      ipAddress: request.ip,
    };
  }

  private readRefreshToken(
    bodyToken: string | undefined,
    request: CookieRequest,
  ): string {
    return bodyToken ?? request.cookies?.[REFRESH_COOKIE] ?? '';
  }

  private setRefreshCookie(response: Response, refreshToken: string): void {
    const ttl = this.config.getOrThrow<number>('JWT_REFRESH_TTL_SECONDS');
    response.cookie(REFRESH_COOKIE, refreshToken, {
      httpOnly: true,
      secure: this.config.get<string>('NODE_ENV') === 'production',
      sameSite: 'lax',
      path: '/api/v1/auth',
      maxAge: ttl * 1000,
    });
  }

  private clearRefreshCookie(response: Response): void {
    response.clearCookie(REFRESH_COOKIE, {
      httpOnly: true,
      secure: this.config.get<string>('NODE_ENV') === 'production',
      sameSite: 'lax',
      path: '/api/v1/auth',
    });
  }
}
