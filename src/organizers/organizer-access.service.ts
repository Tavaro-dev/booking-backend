import {
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type {
  Organizer,
  OrganizerMember,
  OrganizerMemberRole,
} from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import type { AuthUser } from '../auth/types/auth-user.js';

export type OrganizerPermission = 'organizer.manage' | 'events.manage';

export type OrganizerAccess = {
  organizer: Organizer;
  membership: OrganizerMember | null;
  isAdmin: boolean;
};

@Injectable()
export class OrganizerAccessService {
  constructor(private readonly prisma: PrismaService) {}

  isPlatformAdmin(user: AuthUser): boolean {
    return user.roles.includes('ADMIN') || user.roles.includes('SUPER_ADMIN');
  }

  async requireOrganizer(organizerId: string): Promise<Organizer> {
    const organizer = await this.prisma.organizer.findUnique({
      where: { id: organizerId },
    });
    if (!organizer) {
      throw new NotFoundException('Organizer not found');
    }
    return organizer;
  }

  async requireMember(
    user: AuthUser,
    organizerId: string,
  ): Promise<OrganizerAccess> {
    const organizer = await this.requireOrganizer(organizerId);
    if (this.isPlatformAdmin(user)) {
      return { organizer, membership: null, isAdmin: true };
    }

    const membership = await this.prisma.organizerMember.findUnique({
      where: {
        organizerId_userId: { organizerId, userId: user.id },
      },
    });

    if (!membership || membership.status !== 'ACTIVE') {
      throw new ForbiddenException('You cannot access this organizer');
    }

    return { organizer, membership, isAdmin: false };
  }

  async requirePermission(
    user: AuthUser,
    organizerId: string,
    permission: OrganizerPermission,
  ): Promise<OrganizerAccess> {
    const access = await this.requireMember(user, organizerId);
    if (access.isAdmin || access.membership?.role === 'OWNER') {
      return access;
    }

    if (this.roleGrants(access.membership?.role, permission)) {
      return access;
    }

    const assigned = await this.prisma.organizerMemberPermission.findFirst({
      where: {
        memberId: access.membership?.id,
        permission: { code: permission },
      },
    });
    if (!assigned) {
      throw new ForbiddenException('Insufficient organizer permissions');
    }
    return access;
  }

  private roleGrants(
    role: OrganizerMemberRole | undefined,
    permission: OrganizerPermission,
  ): boolean {
    if (role === 'STAFF' && permission === 'events.manage') {
      return true;
    }
    return false;
  }
}
