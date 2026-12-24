import { Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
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

@Injectable()
export class SessionService {
  private readonly refreshTtlSeconds: number;

  constructor(
    private readonly prisma: PrismaService,
    config: ConfigService,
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
      return {
        sessionId: session.id,
        refreshToken: nextToken,
        expiresAt: session.expiresAt,
      };
    }

    const reused = await this.prisma.authSession.findFirst({
      where: { previousRefreshTokenHash: currentHash },
    });
    // Two requests can arrive together with the same refresh token, for example a page and its data.
    // A reuse within a few seconds is that race, not a stolen token.
    if (
      reused &&
      !reused.revokedAt &&
      reused.expiresAt > now &&
      reused.lastUsedAt &&
      now.getTime() - reused.lastUsedAt.getTime() <= 15_000
    ) {
      const raced = await this.prisma.authSession.updateMany({
        where: {
          id: reused.id,
          refreshTokenHash: reused.refreshTokenHash,
          revokedAt: null,
        },
        data: {
          previousRefreshTokenHash: reused.refreshTokenHash,
          refreshTokenHash: nextHash,
          lastUsedAt: now,
        },
      });
      if (raced.count === 1) {
        return {
          sessionId: reused.id,
          refreshToken: nextToken,
          expiresAt: reused.expiresAt,
        };
      }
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
}
