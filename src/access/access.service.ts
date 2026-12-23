import {
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import type { AuthUser } from '../auth/types/auth-user.js';

@Injectable()
export class AccessService {
  constructor(private readonly prisma: PrismaService) {}

  me(user: AuthUser) {
    return {
      id: user.id,
      roles: user.roles,
      organizerIds: user.organizerIds,
    };
  }

  roleProbe(user: AuthUser, role: string) {
    return { ok: true, role, userId: user.id };
  }

  async organizerResource(user: AuthUser, organizerId: string) {
    const isAdmin =
      user.roles.includes('ADMIN') || user.roles.includes('SUPER_ADMIN');
    const isMember = user.organizerIds.includes(organizerId);

    if (!isAdmin && !isMember) {
      throw new ForbiddenException('You cannot access this organizer');
    }

    const organizer = await this.prisma.organizer.findUnique({
      where: { id: organizerId },
      select: { id: true, name: true, slug: true, status: true },
    });
    if (!organizer) {
      throw new NotFoundException('Organizer not found');
    }
    return organizer;
  }
}
