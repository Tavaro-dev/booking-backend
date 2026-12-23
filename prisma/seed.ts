import { hash } from '@node-rs/argon2';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../src/generated/prisma/client.js';
import {
  PERMISSIONS,
  ROLE_PERMISSIONS,
  SYSTEM_ROLES,
} from '../src/cli/roles.js';

const databaseUrl =
  process.env.DATABASE_URL ??
  'postgresql://booking:booking@localhost:5432/booking';

const adapter = new PrismaPg({ connectionString: databaseUrl });
const prisma = new PrismaClient({ adapter });

const ids = {
  superAdmin: '0193a0a0-0000-7000-8000-000000000001',
  admin: '0193a0a0-0000-7000-8000-000000000002',
  organizerUser: '0193a0a0-0000-7000-8000-000000000003',
  staffUser: '0193a0a0-0000-7000-8000-000000000004',
  gateUser: '0193a0a0-0000-7000-8000-000000000005',
  customer: '0193a0a0-0000-7000-8000-000000000006',
  organizer: '0193a0a0-0000-7000-8000-000000000101',
  ownerMember: '0193a0a0-0000-7000-8000-000000000102',
  staffMember: '0193a0a0-0000-7000-8000-000000000103',
  gateMember: '0193a0a0-0000-7000-8000-000000000104',
} as const;

const SEED_PASSWORD = process.env.SEED_USER_PASSWORD ?? 'DevPassword123!';

async function main() {
  const passwordHash = await hash(SEED_PASSWORD, {
    algorithm: 2,
    memoryCost: 19_456,
    timeCost: 2,
    parallelism: 1,
  });

  for (const [code, description] of PERMISSIONS) {
    await prisma.permission.upsert({
      where: { code },
      update: { description },
      create: { code, description },
    });
  }

  const permissionRows = await prisma.permission.findMany();
  const permissionByCode = new Map(
    permissionRows.map((permission) => [permission.code, permission.id]),
  );

  for (const name of SYSTEM_ROLES) {
    const role = await prisma.role.upsert({
      where: { name },
      update: { description: `${name} role` },
      create: { name, description: `${name} role` },
    });

    for (const code of ROLE_PERMISSIONS[name]) {
      const permissionId = permissionByCode.get(code);
      if (!permissionId) {
        throw new Error(`Missing permission ${code}`);
      }
      await prisma.rolePermission.upsert({
        where: {
          roleId_permissionId: { roleId: role.id, permissionId },
        },
        update: {},
        create: { roleId: role.id, permissionId },
      });
    }
  }

  const users = [
    {
      id: ids.superAdmin,
      email: 'superadmin@booking.local',
      firstName: 'Super',
      lastName: 'Admin',
      role: 'SUPER_ADMIN' as const,
    },
    {
      id: ids.admin,
      email: 'admin@booking.local',
      firstName: 'Platform',
      lastName: 'Admin',
      role: 'ADMIN' as const,
    },
    {
      id: ids.organizerUser,
      email: 'organizer@booking.local',
      firstName: 'Asha',
      lastName: 'Rao',
      role: 'ORGANIZER' as const,
    },
    {
      id: ids.staffUser,
      email: 'staff@booking.local',
      firstName: 'Nikhil',
      lastName: 'Shah',
      role: 'ORGANIZER_STAFF' as const,
    },
    {
      id: ids.gateUser,
      email: 'gate@booking.local',
      firstName: 'Meera',
      lastName: 'Iyer',
      role: 'GATE_STAFF' as const,
    },
    {
      id: ids.customer,
      email: 'customer@booking.local',
      firstName: 'Rahul',
      lastName: 'Menon',
      role: 'CUSTOMER' as const,
    },
  ];

  for (const user of users) {
    await prisma.user.upsert({
      where: { email: user.email },
      update: {
        firstName: user.firstName,
        lastName: user.lastName,
        passwordHash,
        status: 'ACTIVE',
        emailVerifiedAt: new Date('2026-01-01T00:00:00.000Z'),
      },
      create: {
        id: user.id,
        email: user.email,
        passwordHash,
        firstName: user.firstName,
        lastName: user.lastName,
        status: 'ACTIVE',
        emailVerifiedAt: new Date('2026-01-01T00:00:00.000Z'),
      },
    });

    const persisted = await prisma.user.findUniqueOrThrow({
      where: { email: user.email },
    });
    const role = await prisma.role.findUniqueOrThrow({
      where: { name: user.role },
    });
    await prisma.userRole.upsert({
      where: {
        userId_roleId: { userId: persisted.id, roleId: role.id },
      },
      update: {},
      create: { userId: persisted.id, roleId: role.id },
    });
  }

  const organizerUser = await prisma.user.findUniqueOrThrow({
    where: { email: 'organizer@booking.local' },
  });
  const staffUser = await prisma.user.findUniqueOrThrow({
    where: { email: 'staff@booking.local' },
  });
  const gateUser = await prisma.user.findUniqueOrThrow({
    where: { email: 'gate@booking.local' },
  });

  await prisma.organizer.upsert({
    where: { slug: 'navedhana-live' },
    update: { name: 'Navedhana Live', status: 'ACTIVE' },
    create: {
      id: ids.organizer,
      ownerUserId: organizerUser.id,
      name: 'Navedhana Live',
      slug: 'navedhana-live',
      description: 'Development organizer for local seed data.',
      status: 'ACTIVE',
    },
  });

  const organizer = await prisma.organizer.findUniqueOrThrow({
    where: { slug: 'navedhana-live' },
  });

  const members = [
    {
      id: ids.ownerMember,
      userId: organizerUser.id,
      role: 'OWNER' as const,
    },
    {
      id: ids.staffMember,
      userId: staffUser.id,
      role: 'STAFF' as const,
    },
    {
      id: ids.gateMember,
      userId: gateUser.id,
      role: 'GATE' as const,
    },
  ];

  for (const member of members) {
    await prisma.organizerMember.upsert({
      where: {
        organizerId_userId: {
          organizerId: organizer.id,
          userId: member.userId,
        },
      },
      update: { role: member.role, status: 'ACTIVE', joinedAt: new Date() },
      create: {
        id: member.id,
        organizerId: organizer.id,
        userId: member.userId,
        role: member.role,
        status: 'ACTIVE',
        joinedAt: new Date(),
      },
    });
  }

  const permissionRowsForMembers = await prisma.permission.findMany({
    where: {
      code: { in: ['organizer.manage', 'events.manage', 'tickets.scan'] },
    },
  });
  const permissionIdByCode = new Map(
    permissionRowsForMembers.map((permission) => [
      permission.code,
      permission.id,
    ]),
  );
  const memberPermissionCodes: Record<string, string[]> = {
    OWNER: ['organizer.manage', 'events.manage'],
    STAFF: ['events.manage'],
    GATE: ['tickets.scan'],
  };
  const persistedMembers = await prisma.organizerMember.findMany({
    where: { organizerId: organizer.id },
  });
  for (const member of persistedMembers) {
    for (const code of memberPermissionCodes[member.role] ?? []) {
      const permissionId = permissionIdByCode.get(code);
      if (!permissionId) {
        throw new Error(`Missing permission ${code}`);
      }
      await prisma.organizerMemberPermission.upsert({
        where: {
          memberId_permissionId: {
            memberId: member.id,
            permissionId,
          },
        },
        update: {},
        create: { memberId: member.id, permissionId },
      });
    }
  }
}

main()
  .then(async () => {
    await prisma.$disconnect();
  })
  .catch(async (error: unknown) => {
    console.error(error);
    await prisma.$disconnect();
    process.exit(1);
  });
