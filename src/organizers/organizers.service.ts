import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { slugify, withSlugSuffix } from '../common/slug.js';
import type { AuthUser } from '../auth/types/auth-user.js';
import { MailOutboxService } from '../auth/mail-outbox.service.js';
import type { AssignPermissionsDto } from './dto/assign-permissions.dto.js';
import type { CreateOrganizerDto } from './dto/create-organizer.dto.js';
import type { InviteMemberDto } from './dto/invite-member.dto.js';
import type { UpdateMemberDto } from './dto/update-member.dto.js';
import type { UpdateOrganizerDto } from './dto/update-organizer.dto.js';
import type { UpsertVenueDto } from './dto/upsert-venue.dto.js';
import { OrganizerAccessService } from './organizer-access.service.js';

const ORGANIZER_PERMISSION_CODES = [
  'events.manage',
  'organizer.manage',
  'tickets.scan',
] as const;

@Injectable()
export class OrganizersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: OrganizerAccessService,
    private readonly mail: MailOutboxService,
  ) {}

  async create(user: AuthUser, dto: CreateOrganizerDto) {
    const slug = await this.allocateSlug(dto.slug ?? slugify(dto.name));
    const organizerRole = await this.prisma.role.findUniqueOrThrow({
      where: { name: 'ORGANIZER' },
    });

    const organizer = await this.prisma.$transaction(async (tx) => {
      const created = await tx.organizer.create({
        data: {
          ownerUserId: user.id,
          name: dto.name.trim(),
          slug,
          description: dto.description?.trim(),
          status: 'ACTIVE',
        },
      });

      await tx.organizerMember.create({
        data: {
          organizerId: created.id,
          userId: user.id,
          role: 'OWNER',
          status: 'ACTIVE',
          joinedAt: new Date(),
        },
      });

      await tx.userRole.upsert({
        where: {
          userId_roleId: { userId: user.id, roleId: organizerRole.id },
        },
        update: {},
        create: { userId: user.id, roleId: organizerRole.id },
      });

      return created;
    });

    return this.toOrganizer(organizer);
  }

  async listMine(user: AuthUser) {
    const memberships = await this.prisma.organizerMember.findMany({
      where: {
        userId: user.id,
        status: { in: ['ACTIVE', 'INVITED'] },
      },
      include: { organizer: true },
      orderBy: { createdAt: 'desc' },
    });

    return memberships.map((membership) => ({
      ...this.toOrganizer(membership.organizer),
      membership: {
        id: membership.id,
        role: membership.role,
        status: membership.status,
      },
    }));
  }

  async getForMember(user: AuthUser, organizerId: string) {
    const { organizer } = await this.access.requireMember(user, organizerId);
    return this.toOrganizer(organizer);
  }

  async update(user: AuthUser, organizerId: string, dto: UpdateOrganizerDto) {
    await this.access.requirePermission(user, organizerId, 'organizer.manage');
    const organizer = await this.prisma.organizer.update({
      where: { id: organizerId },
      data: {
        ...(dto.name ? { name: dto.name.trim() } : {}),
        ...(dto.description !== undefined
          ? { description: dto.description.trim() }
          : {}),
      },
    });
    return this.toOrganizer(organizer);
  }

  async dashboard(user: AuthUser, organizerId: string) {
    const { membership, isAdmin } = await this.access.requireMember(
      user,
      organizerId,
    );
    if (!isAdmin && membership?.role === 'GATE') {
      throw new ForbiddenException('Insufficient organizer permissions');
    }

    const events = await this.prisma.event.groupBy({
      by: ['status'],
      where: { organizerId },
      _count: { _all: true },
    });
    const inventory = await this.prisma.ticketInventory.aggregate({
      where: { ticketType: { event: { organizerId } } },
      _sum: {
        totalQuantity: true,
        reservedQuantity: true,
        soldQuantity: true,
      },
    });
    const members = await this.prisma.organizerMember.groupBy({
      by: ['status'],
      where: { organizerId },
      _count: { _all: true },
    });

    const eventCounts = {
      draft: 0,
      published: 0,
      unpublished: 0,
      cancelled: 0,
      completed: 0,
      total: 0,
    };
    for (const row of events) {
      const key = row.status.toLowerCase() as keyof typeof eventCounts;
      if (key !== 'total') {
        eventCounts[key] = row._count._all;
      }
      eventCounts.total += row._count._all;
    }

    const memberCounts = { active: 0, invited: 0, removed: 0 };
    for (const row of members) {
      const key = row.status.toLowerCase() as keyof typeof memberCounts;
      memberCounts[key] = row._count._all;
    }

    return {
      organizerId,
      events: eventCounts,
      inventory: {
        totalQuantity: inventory._sum.totalQuantity ?? 0,
        reservedQuantity: inventory._sum.reservedQuantity ?? 0,
        soldQuantity: inventory._sum.soldQuantity ?? 0,
      },
      members: memberCounts,
    };
  }

  async listMembers(user: AuthUser, organizerId: string) {
    await this.access.requirePermission(user, organizerId, 'organizer.manage');
    const members = await this.prisma.organizerMember.findMany({
      where: { organizerId, status: { not: 'REMOVED' } },
      include: {
        user: {
          select: { id: true, email: true, firstName: true, lastName: true },
        },
        permissions: { include: { permission: true } },
      },
      orderBy: { createdAt: 'asc' },
    });

    return members.map((member) => this.toMember(member));
  }

  async invite(user: AuthUser, organizerId: string, dto: InviteMemberDto) {
    await this.access.requirePermission(user, organizerId, 'organizer.manage');
    const invitee = await this.prisma.user.findUnique({
      where: { email: dto.email },
    });
    if (!invitee || invitee.status === 'DEACTIVATED') {
      throw new NotFoundException('Invitee must have an active account');
    }
    if (invitee.id === user.id) {
      throw new BadRequestException('You cannot invite yourself');
    }

    const permissionIds = await this.resolvePermissionIds(
      dto.permissionCodes ?? this.defaultPermissions(dto.role),
    );

    const existing = await this.prisma.organizerMember.findUnique({
      where: {
        organizerId_userId: { organizerId, userId: invitee.id },
      },
    });
    if (existing && existing.status !== 'REMOVED') {
      throw new ConflictException('User is already a member of this organizer');
    }

    const member = await this.prisma.$transaction(async (tx) => {
      const saved = existing
        ? await tx.organizerMember.update({
            where: { id: existing.id },
            data: {
              role: dto.role,
              status: 'INVITED',
              invitedAt: new Date(),
              joinedAt: null,
            },
          })
        : await tx.organizerMember.create({
            data: {
              organizerId,
              userId: invitee.id,
              role: dto.role,
              status: 'INVITED',
            },
          });

      await tx.organizerMemberPermission.deleteMany({
        where: { memberId: saved.id },
      });
      if (permissionIds.length > 0) {
        await tx.organizerMemberPermission.createMany({
          data: permissionIds.map((permissionId) => ({
            memberId: saved.id,
            permissionId,
          })),
        });
      }
      return saved;
    });

    await this.mail.enqueue(invitee.id, {
      to: invitee.email,
      type: 'ORGANIZER_INVITE',
      token: member.id,
    });

    return this.getMember(member.id);
  }

  async acceptInvite(user: AuthUser, memberId: string) {
    const member = await this.prisma.organizerMember.findUnique({
      where: { id: memberId },
    });
    if (!member || member.userId !== user.id || member.status !== 'INVITED') {
      throw new NotFoundException('Invite not found');
    }

    const roleName = member.role === 'GATE' ? 'GATE_STAFF' : 'ORGANIZER_STAFF';
    const role = await this.prisma.role.findUniqueOrThrow({
      where: { name: roleName },
    });

    await this.prisma.$transaction([
      this.prisma.organizerMember.update({
        where: { id: member.id },
        data: { status: 'ACTIVE', joinedAt: new Date() },
      }),
      this.prisma.userRole.upsert({
        where: { userId_roleId: { userId: user.id, roleId: role.id } },
        update: {},
        create: { userId: user.id, roleId: role.id },
      }),
    ]);

    return this.getMember(member.id);
  }

  async updateMember(
    user: AuthUser,
    organizerId: string,
    memberId: string,
    dto: UpdateMemberDto,
  ) {
    await this.access.requirePermission(user, organizerId, 'organizer.manage');
    const member = await this.requireManagedMember(organizerId, memberId);
    if (dto.role) {
      await this.prisma.organizerMember.update({
        where: { id: member.id },
        data: { role: dto.role },
      });
    }
    return this.getMember(member.id);
  }

  async assignPermissions(
    user: AuthUser,
    organizerId: string,
    memberId: string,
    dto: AssignPermissionsDto,
  ) {
    await this.access.requirePermission(user, organizerId, 'organizer.manage');
    const member = await this.requireManagedMember(organizerId, memberId);
    const permissionIds = await this.resolvePermissionIds(dto.permissionCodes);

    await this.prisma.$transaction([
      this.prisma.organizerMemberPermission.deleteMany({
        where: { memberId: member.id },
      }),
      ...(permissionIds.length > 0
        ? [
            this.prisma.organizerMemberPermission.createMany({
              data: permissionIds.map((permissionId) => ({
                memberId: member.id,
                permissionId,
              })),
            }),
          ]
        : []),
    ]);

    return this.getMember(member.id);
  }

  async removeMember(user: AuthUser, organizerId: string, memberId: string) {
    await this.access.requirePermission(user, organizerId, 'organizer.manage');
    const member = await this.requireManagedMember(organizerId, memberId);
    await this.prisma.organizerMember.update({
      where: { id: member.id },
      data: { status: 'REMOVED' },
    });
    return { message: 'Member removed' };
  }

  async listVenues(user: AuthUser, organizerId: string) {
    await this.access.requireMember(user, organizerId);
    const venues = await this.prisma.venue.findMany({
      where: { organizerId },
      orderBy: { name: 'asc' },
    });
    return venues.map((venue) => this.toVenue(venue));
  }

  async createVenue(user: AuthUser, organizerId: string, dto: UpsertVenueDto) {
    await this.access.requirePermission(user, organizerId, 'events.manage');
    const venue = await this.prisma.venue.create({
      data: this.venueData(organizerId, dto),
    });
    return this.toVenue(venue);
  }

  async updateVenue(
    user: AuthUser,
    organizerId: string,
    venueId: string,
    dto: UpsertVenueDto,
  ) {
    await this.access.requirePermission(user, organizerId, 'events.manage');
    const venue = await this.prisma.venue.findFirst({
      where: { id: venueId, organizerId },
    });
    if (!venue) {
      throw new NotFoundException('Venue not found');
    }
    const updated = await this.prisma.venue.update({
      where: { id: venue.id },
      data: this.venueData(organizerId, dto),
    });
    return this.toVenue(updated);
  }

  private async requireManagedMember(organizerId: string, memberId: string) {
    const member = await this.prisma.organizerMember.findFirst({
      where: { id: memberId, organizerId },
    });
    if (!member || member.status === 'REMOVED') {
      throw new NotFoundException('Member not found');
    }
    if (member.role === 'OWNER') {
      throw new ForbiddenException('The organizer owner cannot be modified');
    }
    return member;
  }

  private async getMember(memberId: string) {
    const member = await this.prisma.organizerMember.findUniqueOrThrow({
      where: { id: memberId },
      include: {
        user: {
          select: { id: true, email: true, firstName: true, lastName: true },
        },
        permissions: { include: { permission: true } },
      },
    });
    return this.toMember(member);
  }

  private async resolvePermissionIds(codes: string[]): Promise<string[]> {
    const unique = [...new Set(codes)];
    if (
      unique.some(
        (code) =>
          !ORGANIZER_PERMISSION_CODES.includes(
            code as (typeof ORGANIZER_PERMISSION_CODES)[number],
          ),
      )
    ) {
      throw new BadRequestException('Unknown organizer permission');
    }
    if (unique.length === 0) {
      return [];
    }
    const permissions = await this.prisma.permission.findMany({
      where: { code: { in: unique } },
    });
    if (permissions.length !== unique.length) {
      throw new BadRequestException('Unknown organizer permission');
    }
    return permissions.map((permission) => permission.id);
  }

  private defaultPermissions(role: 'STAFF' | 'GATE'): string[] {
    return role === 'GATE' ? ['tickets.scan'] : ['events.manage'];
  }

  private async allocateSlug(base: string): Promise<string> {
    for (let attempt = 1; attempt < 50; attempt += 1) {
      const slug = withSlugSuffix(base, attempt);
      const existing = await this.prisma.organizer.findUnique({
        where: { slug },
      });
      if (!existing) {
        return slug;
      }
    }
    throw new ConflictException('Unable to allocate an organizer slug');
  }

  private venueData(organizerId: string, dto: UpsertVenueDto) {
    return {
      organizerId,
      name: dto.name.trim(),
      addressLine1: dto.addressLine1.trim(),
      addressLine2: dto.addressLine2?.trim(),
      city: dto.city.trim(),
      state: dto.state?.trim(),
      postalCode: dto.postalCode?.trim(),
      country: dto.country?.trim() || 'IN',
      timezone: dto.timezone?.trim() || 'Asia/Kolkata',
      latitude:
        dto.latitude === undefined
          ? undefined
          : new Prisma.Decimal(dto.latitude),
      longitude:
        dto.longitude === undefined
          ? undefined
          : new Prisma.Decimal(dto.longitude),
      capacity: dto.capacity,
    };
  }

  private toOrganizer(organizer: {
    id: string;
    name: string;
    slug: string;
    description: string | null;
    status: string;
    createdAt: Date;
    updatedAt: Date;
  }) {
    return {
      id: organizer.id,
      name: organizer.name,
      slug: organizer.slug,
      description: organizer.description,
      status: organizer.status,
      createdAt: organizer.createdAt,
      updatedAt: organizer.updatedAt,
    };
  }

  private toMember(member: {
    id: string;
    role: string;
    status: string;
    invitedAt: Date;
    joinedAt: Date | null;
    user: { id: string; email: string; firstName: string; lastName: string };
    permissions: { permission: { code: string } }[];
  }) {
    return {
      id: member.id,
      role: member.role,
      status: member.status,
      invitedAt: member.invitedAt,
      joinedAt: member.joinedAt,
      user: member.user,
      permissionCodes: member.permissions.map((row) => row.permission.code),
    };
  }

  private toVenue(venue: {
    id: string;
    name: string;
    addressLine1: string;
    addressLine2: string | null;
    city: string;
    state: string | null;
    postalCode: string | null;
    country: string;
    timezone: string;
    latitude: Prisma.Decimal | null;
    longitude: Prisma.Decimal | null;
    capacity: number | null;
  }) {
    return {
      id: venue.id,
      name: venue.name,
      addressLine1: venue.addressLine1,
      addressLine2: venue.addressLine2,
      city: venue.city,
      state: venue.state,
      postalCode: venue.postalCode,
      country: venue.country,
      timezone: venue.timezone,
      latitude: venue.latitude?.toString() ?? null,
      longitude: venue.longitude?.toString() ?? null,
      capacity: venue.capacity,
    };
  }
}
