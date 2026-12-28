import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Redis } from 'ioredis';
import { randomInt } from 'node:crypto';
import { REDIS } from '../infrastructure/redis/redis.constants.js';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  EMAIL_VERIFICATION_TTL_MS,
  GENERIC_REGISTER_MESSAGE,
  GENERIC_RESET_MESSAGE,
  GENERIC_VERIFY_MESSAGE,
  INVALID_CREDENTIALS_MESSAGE,
  LOCK_MS,
  LOGIN_CODE_TRIES,
  LOGIN_CODE_TTL_MS,
  MAX_FAILS_ANYWHERE,
  MAX_FAILS_HERE,
  PASSWORD_RESET_TTL_MS,
} from './auth.constants.js';
import { createOpaqueToken, hashToken } from './crypto/token-hash.js';
import type { ChangePasswordDto } from './dto/change-password.dto.js';
import type { DeactivateAccountDto } from './dto/deactivate-account.dto.js';
import type { LoginCodeDto, LoginDto } from './dto/login.dto.js';
import type { RegisterDto } from './dto/register.dto.js';
import type { ResetPasswordDto } from './dto/reset-password.dto.js';
import { MailOutboxService } from './mail-outbox.service.js';
import { PasswordService } from './password.service.js';
import {
  SessionService,
  type SessionMetadata,
} from './session.service.js';
import { TokenService } from './token.service.js';
import type { AuthUser } from './types/auth-user.js';

export type AuthTokens = {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  tokenType: 'Bearer';
};

type SignedIn = AuthTokens & { user: ReturnType<AuthService['toPublicUser']> };
type CodeNeeded = { codeNeeded: true; challenge: string };

@Injectable()
export class AuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly passwords: PasswordService,
    private readonly tokens: TokenService,
    private readonly sessions: SessionService,
    private readonly mail: MailOutboxService,
    private readonly config: ConfigService,
    @Inject(REDIS) private readonly redis: Redis,
  ) {}

  async register(dto: RegisterDto): Promise<{ message: string }> {
    const existing = await this.prisma.user.findUnique({
      where: { email: dto.email },
    });

    if (existing) {
      if (existing.status === 'PENDING_VERIFICATION') {
        await this.issueEmailToken(
          existing.id,
          existing.email,
          'EMAIL_VERIFICATION',
          'EMAIL_VERIFICATION',
          EMAIL_VERIFICATION_TTL_MS,
        );
      }
      return { message: GENERIC_REGISTER_MESSAGE };
    }

    try {
      const user = await this.prisma.user.create({
        data: {
          email: dto.email,
          passwordHash: await this.passwords.hash(dto.password),
          firstName: dto.firstName.trim(),
          lastName: dto.lastName.trim(),
          status: 'PENDING_VERIFICATION',
          roles: {
            create: {
              role: { connect: { name: 'CUSTOMER' } },
            },
          },
        },
      });

      await this.issueEmailToken(
        user.id,
        user.email,
        'EMAIL_VERIFICATION',
        'EMAIL_VERIFICATION',
        EMAIL_VERIFICATION_TTL_MS,
      );
    } catch (error) {
      if (!this.isUniqueViolation(error)) {
        throw error;
      }
    }

    return { message: GENERIC_REGISTER_MESSAGE };
  }

  async verifyEmail(token: string): Promise<{ message: string }> {
    const record = await this.consumeToken(token, 'EMAIL_VERIFICATION');
    await this.prisma.user.update({
      where: { id: record.userId },
      data: {
        status: 'ACTIVE',
        emailVerifiedAt: new Date(),
      },
    });
    return { message: 'Email verified' };
  }

  async resendVerification(email: string): Promise<{ message: string }> {
    const user = await this.prisma.user.findUnique({ where: { email } });
    if (user?.status === 'PENDING_VERIFICATION') {
      await this.issueEmailToken(
        user.id,
        user.email,
        'EMAIL_VERIFICATION',
        'EMAIL_VERIFICATION',
        EMAIL_VERIFICATION_TTL_MS,
      );
    }
    return { message: GENERIC_VERIFY_MESSAGE };
  }

  async login(dto: LoginDto, metadata: SessionMetadata): Promise<SignedIn | CodeNeeded> {
    const user = await this.prisma.user.findUnique({
      where: { email: dto.email },
      include: { roles: { include: { role: true } } },
    });
    const passwordOk = await this.passwords.verify(
      dto.password,
      user?.passwordHash,
    );

    if (!user || !passwordOk || user.status === 'DEACTIVATED') {
      if (user && !passwordOk && user.status !== 'DEACTIVATED') {
        await this.countFailure(user, metadata.ipAddress);
      }
      throw new UnauthorizedException(INVALID_CREDENTIALS_MESSAGE);
    }

    if ((user.lockedUntil && user.lockedUntil.getTime() > Date.now()) || (await this.lockedHere(user, metadata.ipAddress))) {
      throw new UnauthorizedException(INVALID_CREDENTIALS_MESSAGE);
    }

    if (user.status !== 'ACTIVE' || !user.emailVerifiedAt) {
      throw new ForbiddenException('Email verification required');
    }

    const staff = user.roles.some((row) => row.role.name !== 'CUSTOMER');
    if (staff && this.config.get<string>('STAFF_LOGIN_CODE') === 'true') {
      return this.sendLoginCode(user);
    }
    return this.finishLogin(user, metadata);
  }

  /** The second step: the code from the email. Each code can be tried a few times only. */
  async loginCode(dto: LoginCodeDto, metadata: SessionMetadata): Promise<SignedIn> {
    const wrong = new UnauthorizedException("That code isn't right, or it has run out.");
    const [tried] = await this.prisma.authToken.updateManyAndReturn({
      where: { tokenHash: hashToken(dto.challenge), type: 'LOGIN_CODE', consumedAt: null, expiresAt: { gt: new Date() }, tries: { lt: LOGIN_CODE_TRIES } },
      data: { tries: { increment: 1 } },
    });
    if (!tried || tried.codeHash !== hashToken(`${dto.challenge}:${dto.code}`)) {
      throw wrong;
    }
    await this.consumeToken(dto.challenge, 'LOGIN_CODE');
    const user = await this.prisma.user.findUniqueOrThrow({
      where: { id: tried.userId },
      include: { roles: { include: { role: true } } },
    });
    if (user.status !== 'ACTIVE') {
      throw wrong;
    }
    return this.finishLogin(user, metadata);
  }

  private async sendLoginCode(user: { id: string; email: string }): Promise<CodeNeeded> {
    const recent = await this.prisma.authToken.count({
      where: { userId: user.id, type: 'LOGIN_CODE', createdAt: { gt: new Date(Date.now() - LOCK_MS) } },
    });
    if (recent >= 10) {
      throw new UnauthorizedException('Too many codes were sent. Please wait 15 minutes.');
    }
    const challenge = createOpaqueToken();
    const code = String(randomInt(1_000_000)).padStart(6, '0');
    await this.prisma.authToken.create({
      data: {
        userId: user.id,
        type: 'LOGIN_CODE',
        tokenHash: hashToken(challenge),
        codeHash: hashToken(`${challenge}:${code}`),
        expiresAt: new Date(Date.now() + LOGIN_CODE_TTL_MS),
      },
    });
    await this.mail.enqueue(user.id, { to: user.email, type: 'LOGIN_CODE', token: code });
    return { codeNeeded: true, challenge };
  }

  /** Wrong tries from one address are kept apart, so nobody can lock someone else out. A new password starts afresh. */
  private failKey(user: { id: string; passwordHash: string }, ip = '') {
    return `auth:fails:${user.id}:${hashToken(user.passwordHash).slice(0, 12)}:${ip}`;
  }

  private async lockedHere(user: { id: string; passwordHash: string }, ip?: string): Promise<boolean> {
    const fails = await this.redis.get(this.failKey(user, ip)).catch(() => null); // without Redis the account-wide limit is left
    return Number(fails ?? 0) >= MAX_FAILS_HERE;
  }

  private async countFailure(user: { id: string; passwordHash: string }, ip?: string): Promise<void> {
    const key = this.failKey(user, ip);
    try {
      if ((await this.redis.incr(key)) === 1) {
        await this.redis.pexpire(key, LOCK_MS);
      }
    } catch {
      // counted for the account below
    }
    const { failedLogins } = await this.prisma.user.update({
      where: { id: user.id },
      data: { failedLogins: { increment: 1 } },
      select: { failedLogins: true },
    });
    if (failedLogins >= MAX_FAILS_ANYWHERE) {
      await this.prisma.user.update({
        where: { id: user.id },
        data: { failedLogins: 0, lockedUntil: new Date(Date.now() + LOCK_MS) },
      });
    }
  }

  private async finishLogin(
    user: Pick<AuthUser, 'id' | 'email' | 'firstName' | 'lastName' | 'status' | 'emailVerifiedAt'> & { roles: { role: { name: AuthUser['roles'][number] } }[] },
    metadata: SessionMetadata,
  ): Promise<SignedIn> {
    const session = await this.sessions.create(user.id, metadata);
    await this.prisma.user.update({
      where: { id: user.id },
      data: { lastLoginAt: new Date(), failedLogins: 0, lockedUntil: null },
    });

    return {
      ...(await this.issueAccess(user.id, session)),
      user: this.toPublicUser({
        id: user.id,
        email: user.email,
        firstName: user.firstName,
        lastName: user.lastName,
        status: user.status,
        emailVerifiedAt: user.emailVerifiedAt,
        roles: user.roles.map((row) => row.role.name),
        organizerIds: [],
        sessionId: session.sessionId,
      }),
    };
  }

  async refresh(refreshToken: string): Promise<AuthTokens> {
    const rotated = await this.sessions.rotate(refreshToken);
    const session = await this.prisma.authSession.findUniqueOrThrow({
      where: { id: rotated.sessionId },
    });
    const user = await this.prisma.user.findUnique({
      where: { id: session.userId },
    });
    if (!user || user.status !== 'ACTIVE') {
      await this.sessions.revokeSession(session.id);
      throw new UnauthorizedException('Invalid or expired token');
    }
    return this.issueAccess(user.id, rotated);
  }

  async logout(options: {
    refreshToken?: string;
    sessionId?: string;
  }): Promise<{ message: string }> {
    if (options.refreshToken) {
      await this.sessions.revokeByRefreshToken(options.refreshToken);
    } else if (options.sessionId) {
      await this.sessions.revokeSession(options.sessionId);
    }
    return { message: 'Logged out' };
  }

  async logoutAll(userId: string): Promise<{ message: string }> {
    await this.sessions.revokeAllForUser(userId);
    return { message: 'Logged out of all sessions' };
  }

  async forgotPassword(email: string): Promise<{ message: string }> {
    const user = await this.prisma.user.findUnique({ where: { email } });
    if (user && user.status !== 'DEACTIVATED') {
      await this.issueEmailToken(
        user.id,
        user.email,
        'PASSWORD_RESET',
        'PASSWORD_RESET',
        PASSWORD_RESET_TTL_MS,
      );
    }
    return { message: GENERIC_RESET_MESSAGE };
  }

  async resetPassword(dto: ResetPasswordDto): Promise<{ message: string }> {
    const record = await this.consumeToken(dto.token, 'PASSWORD_RESET');
    const passwordHash = await this.passwords.hash(dto.password);
    await this.prisma.$transaction([
      this.prisma.user.update({
        where: { id: record.userId },
        data: { passwordHash, failedLogins: 0, lockedUntil: null },
      }),
      this.prisma.authSession.updateMany({
        where: { userId: record.userId, revokedAt: null },
        data: { revokedAt: new Date() },
      }),
      this.prisma.authToken.updateMany({
        where: {
          userId: record.userId,
          type: 'PASSWORD_RESET',
          consumedAt: null,
        },
        data: { consumedAt: new Date() },
      }),
    ]);
    return { message: 'Password updated' };
  }

  async changePassword(
    user: AuthUser,
    dto: ChangePasswordDto,
  ): Promise<{ message: string }> {
    const record = await this.prisma.user.findUniqueOrThrow({
      where: { id: user.id },
    });
    const matches = await this.passwords.verify(
      dto.currentPassword,
      record.passwordHash,
    );
    if (!matches) {
      throw new UnauthorizedException('Current password is incorrect');
    }
    if (dto.newPassword === dto.currentPassword) {
      throw new BadRequestException('Choose a password different from your current one.');
    }

    await this.prisma.user.update({
      where: { id: user.id },
      data: { passwordHash: await this.passwords.hash(dto.newPassword) },
    });
    await this.sessions.revokeAllForUser(user.id);
    return { message: 'Password updated' };
  }

  async deactivate(
    user: AuthUser,
    dto: DeactivateAccountDto,
  ): Promise<{ message: string }> {
    const record = await this.prisma.user.findUniqueOrThrow({
      where: { id: user.id },
    });
    const matches = await this.passwords.verify(
      dto.password,
      record.passwordHash,
    );
    if (!matches) {
      throw new UnauthorizedException(INVALID_CREDENTIALS_MESSAGE);
    }

    await this.prisma.user.update({
      where: { id: user.id },
      data: { status: 'DEACTIVATED' },
    });
    await this.sessions.revokeAllForUser(user.id);
    return { message: 'Account deactivated' };
  }

  async listSessions(user: AuthUser) {
    const sessions = await this.sessions.listActive(user.id);
    return sessions.map((session) => ({
      ...session,
      current: session.id === user.sessionId,
    }));
  }

  async revokeSession(user: AuthUser, sessionId: string) {
    await this.sessions.revokeSession(sessionId, user.id);
    return { message: 'Session revoked' };
  }

  me(user: AuthUser) {
    return this.toPublicUser(user);
  }

  private async issueAccess(
    userId: string,
    session: { sessionId: string; refreshToken: string },
  ): Promise<AuthTokens> {
    return {
      accessToken: await this.tokens.signAccessToken(userId, session.sessionId),
      refreshToken: session.refreshToken,
      expiresIn: this.tokens.accessTokenTtlSeconds,
      tokenType: 'Bearer',
    };
  }

  private async issueEmailToken(
    userId: string,
    email: string,
    type: 'EMAIL_VERIFICATION' | 'PASSWORD_RESET',
    mailType: string,
    ttlMs: number,
  ): Promise<void> {
    const token = createOpaqueToken();
    await this.prisma.authToken.updateMany({
      where: { userId, type, consumedAt: null },
      data: { consumedAt: new Date() },
    });
    await this.prisma.authToken.create({
      data: {
        userId,
        type,
        tokenHash: hashToken(token),
        expiresAt: new Date(Date.now() + ttlMs),
      },
    });
    await this.mail.enqueue(userId, { to: email, type: mailType, token });
  }

  private async consumeToken(
    token: string,
    type: 'EMAIL_VERIFICATION' | 'PASSWORD_RESET' | 'LOGIN_CODE',
  ) {
    const record = await this.prisma.authToken.findUnique({
      where: { tokenHash: hashToken(token) },
    });
    if (
      !record ||
      record.type !== type ||
      record.consumedAt ||
      record.expiresAt.getTime() <= Date.now()
    ) {
      throw new BadRequestException('Invalid or expired token');
    }

    const consumed = await this.prisma.authToken.updateMany({
      where: { id: record.id, consumedAt: null },
      data: { consumedAt: new Date() },
    });
    if (consumed.count !== 1) {
      throw new BadRequestException('Invalid or expired token');
    }
    return record;
  }

  private toPublicUser(user: AuthUser) {
    return {
      id: user.id,
      email: user.email,
      firstName: user.firstName,
      lastName: user.lastName,
      status: user.status,
      emailVerifiedAt: user.emailVerifiedAt,
      roles: user.roles,
    };
  }

  private isUniqueViolation(error: unknown): boolean {
    return (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      (error as { code?: string }).code === 'P2002'
    );
  }
}
