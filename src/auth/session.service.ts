import { Inject, Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';
import { REDIS } from '../infrastructure/redis/redis.constants.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { createOpaqueToken, hashToken } from './crypto/token-hash.js';

export type SessionMetadata = {
  userAgent?: string;
  ipAddress?: string;
};

export type IssuedRefresh = {
  sessionId: string;
  refreshToken: string;
  expiresAt: Date;
};

/** Concurrent requests can present the same refresh token. Treat that as a race for this long. */
const REFRESH_GRACE_MS = 15_000;
const REFRESH_GRACE_TTL_SECONDS = 20;

@Injectable()
export class SessionService {
  private readonly refreshTtlSeconds: number;

  constructor(
    private readonly prisma: PrismaService,
    config: ConfigService,
    @Inject(REDIS) private readonly redis: Redis,
  ) {
    this.refreshTtlSeconds = config.getOrThrow<number>(
      'JWT_REFRESH_TTL_SECONDS',
    );
  }

  async create(
    userId: string,
    metadata: SessionMetadata,
  ): Promise<IssuedRefresh> {
    const refreshToken = createOpaqueToken();
    const expiresAt = new Date(Date.now() + this.refreshTtlSeconds * 1000);
    const session = await this.prisma.authSession.create({
      data: {
        userId,
        familyId: randomUUID(),
        refreshTokenHash: hashToken(refreshToken),
        userAgent: metadata.userAgent?.slice(0, 512),
        ipAddress: metadata.ipAddress?.slice(0, 64),
        expiresAt,
      },
    });

    return { sessionId: session.id, refreshToken, expiresAt };
  }

  async rotate(refreshToken: string): Promise<IssuedRefresh> {
    const currentHash = hashToken(refreshToken);
    const nextToken = createOpaqueToken();
    const nextHash = hashToken(nextToken);
    const now = new Date();

    const rotated = await this.prisma.authSession.updateMany({
      where: {
        refreshTokenHash: currentHash,
        revokedAt: null,
        expiresAt: { gt: now },
      },
      data: {
        previousRefreshTokenHash: currentHash,
        refreshTokenHash: nextHash,
        lastUsedAt: now,
      },
    });

    if (rotated.count === 1) {
      const session = await this.prisma.authSession.findUniqueOrThrow({
        where: { refreshTokenHash: nextHash },
      });
      if (session.revokedAt || session.expiresAt <= now) {
        throw new UnauthorizedException('Invalid or expired token');
      }
      const issued = {
        sessionId: session.id,
        refreshToken: nextToken,
        expiresAt: session.expiresAt,
      };
      await this.rememberGrace(currentHash, issued);
      return issued;
    }

    const reused = await this.prisma.authSession.findFirst({
      where: { previousRefreshTokenHash: currentHash },
    });
    // Two requests can arrive together with the same refresh token, for example a page and its data.
    // Return the token that already won, so the browser is not left holding a replaced cookie.
    if (
      reused &&
      !reused.revokedAt &&
      reused.expiresAt > now &&
      reused.lastUsedAt &&
      now.getTime() - reused.lastUsedAt.getTime() <= REFRESH_GRACE_MS
    ) {
      const raced = await this.recallGrace(currentHash, reused.id, now);
      if (raced) {
        return raced;
      }
      throw new UnauthorizedException('Invalid or expired token');
    }
    if (reused) {
      await this.revokeFamily(reused.familyId);
    }

    throw new UnauthorizedException('Invalid or expired token');
  }

  async findActiveByRefreshToken(refreshToken: string) {
    const session = await this.prisma.authSession.findUnique({
      where: { refreshTokenHash: hashToken(refreshToken) },
    });
    if (
      !session ||
      session.revokedAt ||
      session.expiresAt.getTime() <= Date.now()
    ) {
      return null;
    }
    return session;
  }

  async revokeSession(sessionId: string, userId?: string): Promise<void> {
    await this.prisma.authSession.updateMany({
      where: {
        id: sessionId,
        revokedAt: null,
        ...(userId ? { userId } : {}),
      },
      data: { revokedAt: new Date() },
    });
  }

  async revokeByRefreshToken(refreshToken: string): Promise<void> {
    const hash = hashToken(refreshToken);
    const session = await this.prisma.authSession.findFirst({
      where: {
        OR: [{ refreshTokenHash: hash }, { previousRefreshTokenHash: hash }],
      },
    });
    if (!session) {
      return;
    }
    if (session.previousRefreshTokenHash === hash) {
      await this.revokeFamily(session.familyId);
      return;
    }
    await this.revokeSession(session.id);
  }

  async revokeAllForUser(userId: string): Promise<void> {
    await this.prisma.authSession.updateMany({
      where: { userId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
  }

  async revokeFamily(familyId: string): Promise<void> {
    await this.prisma.authSession.updateMany({
      where: { familyId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
  }

  async listActive(userId: string) {
    const now = new Date();
    return this.prisma.authSession.findMany({
      where: { userId, revokedAt: null, expiresAt: { gt: now } },
      orderBy: { lastUsedAt: 'desc' },
      select: {
        id: true,
        userAgent: true,
        ipAddress: true,
        createdAt: true,
        lastUsedAt: true,
        expiresAt: true,
      },
    });
  }

  private graceKey(previousHash: string) {
    return `auth:refresh-grace:${previousHash}`;
  }

  private async rememberGrace(
    previousHash: string,
    issued: IssuedRefresh,
  ): Promise<void> {
    try {
      await this.redis.set(
        this.graceKey(previousHash),
        JSON.stringify({
          sessionId: issued.sessionId,
          refreshToken: issued.refreshToken,
          expiresAt: issued.expiresAt.toISOString(),
        }),
        'EX',
        REFRESH_GRACE_TTL_SECONDS,
      );
    } catch {
      // A missed cache still leaves the winning session intact.
    }
  }

  private async recallGrace(
    previousHash: string,
    sessionId: string,
    now: Date,
  ): Promise<IssuedRefresh | undefined> {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      try {
        const raw = await this.redis.get(this.graceKey(previousHash));
        if (raw) {
          const cached = JSON.parse(raw) as {
            sessionId?: string;
            refreshToken?: string;
            expiresAt?: string;
          };
          if (
            cached.sessionId === sessionId &&
            cached.refreshToken &&
            cached.expiresAt
          ) {
            const session = await this.prisma.authSession.findUnique({
              where: { id: sessionId },
            });
            if (
              session &&
              !session.revokedAt &&
              session.expiresAt > now &&
              session.refreshTokenHash === hashToken(cached.refreshToken)
            ) {
              return {
                sessionId,
                refreshToken: cached.refreshToken,
                expiresAt: session.expiresAt,
              };
            }
          }
          return undefined;
        }
      } catch {
        return undefined;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return undefined;
  }
}
