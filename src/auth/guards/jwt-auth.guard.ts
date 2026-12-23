import {
  CanActivate,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { PrismaService } from '../../prisma/prisma.service.js';
import { IS_PUBLIC_KEY } from '../auth.constants.js';
import { TokenService } from '../token.service.js';
import type { AuthUser } from '../types/auth-user.js';

@Injectable()
export class JwtAuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly tokens: TokenService,
    private readonly prisma: PrismaService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) {
      return true;
    }

    const request = context
      .switchToHttp()
      .getRequest<Request & { user?: AuthUser }>();
    const token = this.readBearer(request);
    if (!token) {
      throw new UnauthorizedException('Authentication required');
    }

    const claims = await this.tokens.verifyAccessToken(token);
    const session = await this.prisma.authSession.findUnique({
      where: { id: claims.sid },
      include: {
        user: {
          include: {
            roles: { include: { role: true } },
            organizerMemberships: {
              where: { status: 'ACTIVE' },
              select: { organizerId: true },
            },
            ownedOrganizers: { select: { id: true } },
          },
        },
      },
    });

    if (
      !session ||
      session.userId !== claims.sub ||
      session.revokedAt ||
      session.expiresAt.getTime() <= Date.now() ||
      session.user.status === 'DEACTIVATED'
    ) {
      throw new UnauthorizedException('Invalid or expired token');
    }

    const organizerIds = new Set<string>([
      ...session.user.organizerMemberships.map((row) => row.organizerId),
      ...session.user.ownedOrganizers.map((row) => row.id),
    ]);

    request.user = {
      id: session.user.id,
      email: session.user.email,
      firstName: session.user.firstName,
      lastName: session.user.lastName,
      status: session.user.status,
      emailVerifiedAt: session.user.emailVerifiedAt,
      roles: session.user.roles.map((row) => row.role.name),
      organizerIds: [...organizerIds],
      sessionId: session.id,
    };

    return true;
  }

  private readBearer(request: Request): string | undefined {
    const header = request.header('authorization');
    if (!header?.startsWith('Bearer ')) {
      return undefined;
    }
    const token = header.slice(7).trim();
    return token.length > 0 ? token : undefined;
  }
}
