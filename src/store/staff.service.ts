import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { PasswordService } from '../auth/password.service.js';
import { SessionService } from '../auth/session.service.js';
import type { AuthUser } from '../auth/types/auth-user.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { type Power, StoreAccess } from './access.js';
import type { StaffCreateDto } from './dto/manage.dto.js';

/** The team: who is on it, their passwords and what they may do. */
@Injectable()
export class StaffService extends StoreAccess {
  constructor(
    protected readonly prisma: PrismaService,
    private readonly passwords: PasswordService,
    private readonly sessions: SessionService,
  ) {
    super();
  }

  async listStaff(user: AuthUser) {
    this.requireAdmin(user);
    const organizerId = await this.organizerIdFor(user);
    const members = await this.prisma.organizerMember.findMany({
      where: { organizerId, status: { not: 'REMOVED' } },
      include: { user: { include: { roles: { include: { role: true } } } } },
      orderBy: { createdAt: 'asc' },
    });
    const admins = await this.prisma.user.findMany({
      where: { roles: { some: { role: { name: { in: ['ADMIN', 'SUPER_ADMIN'] } } } } },
      include: { roles: { include: { role: true } } },
    });
    const rows = [
      ...admins.map((person) => ({
        id: person.id,
        name: `${person.firstName} ${person.lastName}`.trim(),
        email: person.email,
        role: 'admin' as const,
        active: person.status === 'ACTIVE',
        blocked: [] as string[],
      })),
      ...members
        .filter((member) => !admins.some((admin) => admin.id === member.userId))
        .map((member) => ({
          id: member.user.id,
          name: `${member.user.firstName} ${member.user.lastName}`.trim(),
          email: member.user.email,
          role: member.role === 'GATE' ? ('gate' as const) : ('organizer' as const),
          active: member.user.status === 'ACTIVE' && member.status === 'ACTIVE',
          blocked: member.blockedPowers,
        })),
    ];
    return rows;
  }

  async addStaff(user: AuthUser, dto: StaffCreateDto) {
    this.requireAdmin(user);
    const organizerId = await this.organizerIdFor(user);
    const email = dto.email.trim().toLowerCase();
    if (await this.prisma.user.findUnique({ where: { email } })) {
      throw new ConflictException('Someone already has that email.');
    }
    const password = randomBytes(12).toString('base64url');
    const [firstName, ...rest] = dto.name.trim().split(/\s+/);
    const roleName =
      dto.role === 'admin'
        ? 'ADMIN'
        : dto.role === 'gate'
          ? 'GATE_STAFF'
          : 'ORGANIZER_STAFF';
    const role = await this.prisma.role.findUniqueOrThrow({
      where: { name: roleName },
    });
    const created = await this.prisma.user.create({
      data: {
        email,
        passwordHash: await this.passwords.hash(password),
        firstName: firstName || dto.name,
        lastName: rest.join(' ') || '-',
        status: 'ACTIVE',
        emailVerifiedAt: new Date(),
        roles: { create: { roleId: role.id } },
      },
    });
    if (dto.role !== 'admin') {
      await this.prisma.organizerMember.create({
        data: {
          organizerId,
          userId: created.id,
          role: dto.role === 'gate' ? 'GATE' : 'STAFF',
          status: 'ACTIVE',
          joinedAt: new Date(),
        },
      });
    }
    await this.audit(user.id, 'staff.add', created.id);
    return { password };
  }

  /** Team members only: customers' accounts are in the same table. A super admin is out of other admins' reach. */
  private async requireTeammate(actor: AuthUser, id: string, refusal: string) {
    const person = await this.prisma.user.findFirst({
      where: {
        id,
        OR: [
          { roles: { some: { role: { name: { in: ['ADMIN', 'SUPER_ADMIN'] } } } } },
          { organizerMemberships: { some: { organizerId: await this.organizerIdFor(actor), status: { not: 'REMOVED' } } } },
        ],
      },
      select: { roles: { select: { role: { select: { name: true } } } } },
    });
    if (!person) {
      throw new NotFoundException('That person is not on your team.');
    }
    if (person.roles.some((row) => row.role.name === 'SUPER_ADMIN') && !actor.roles.includes('SUPER_ADMIN')) {
      throw new ForbiddenException(refusal);
    }
  }

  /** Replaces a team member's forgotten password with a new random one, shown once to the admin who asked. */
  async resetStaffPassword(actor: AuthUser, id: string) {
    this.requireAdmin(actor);
    if (actor.id === id) {
      throw new BadRequestException('Change your own password on your account page.');
    }
    await this.requireTeammate(actor, id, "Only a super admin can change this person's password.");
    const password = randomBytes(12).toString('base64url');
    await this.prisma.user.update({
      where: { id },
      data: { passwordHash: await this.passwords.hash(password), failedLogins: 0, lockedUntil: null },
    });
    await this.sessions.revokeAllForUser(id);
    await this.audit(actor.id, 'staff.password', id);
    return { password };
  }

  async setStaffActive(actor: AuthUser, id: string, active: boolean) {
    this.requireAdmin(actor);
    if (actor.id === id) {
      throw new BadRequestException("You can't close your own account.");
    }
    await this.requireTeammate(actor, id, "Only a super admin can close or reopen this person's account.");
    await this.prisma.user.update({
      where: { id },
      data: { status: active ? 'ACTIVE' : 'DEACTIVATED' },
    });
    if (!active) {
      await this.sessions.revokeAllForUser(id);
    }
    await this.audit(actor.id, active ? 'staff.reopen' : 'staff.close', id);
  }

  /** Switches things off, or on again, for one person in the office. */
  async setPowers(actor: AuthUser, id: string, blocked: Power[]) {
    this.requireAdmin(actor);
    const { count } = await this.prisma.organizerMember.updateMany({
      where: { organizerId: await this.organizerIdFor(actor), userId: id, role: 'STAFF', status: { not: 'REMOVED' } },
      data: { blockedPowers: [...new Set(blocked)] },
    });
    if (!count) {
      throw new NotFoundException('Only people in the office have these settings.');
    }
    await this.audit(actor.id, `staff.powers:${blocked.join(',') || 'all'}`, id);
  }
}
