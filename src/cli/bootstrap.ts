import { existsSync } from 'node:fs';
import { hash, type Options } from '@node-rs/argon2';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../generated/prisma/client.js';
import { PASSWORD_MIN_LENGTH } from '../auth/auth.constants.js';
import { PERMISSIONS, ROLE_PERMISSIONS, SYSTEM_ROLES } from './roles.js';

if (existsSync('.env')) {
  process.loadEnvFile('.env');
}

const ARGON2_OPTIONS = {
  algorithm: 2,
  memoryCost: 19_456,
  timeCost: 2,
  parallelism: 1,
} as Options;

function requiredDatabaseUrl(): string {
  const url = process.env.DATABASE_URL?.trim();
  if (!url) {
    throw new Error('DATABASE_URL is required to bootstrap booking-backend');
  }
  return url;
}

async function seedRoles(prisma: PrismaClient): Promise<void> {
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
}

async function ensureFirstAdmin(prisma: PrismaClient): Promise<void> {
  const existingAdmin = await prisma.user.findFirst({
    where: {
      roles: { some: { role: { name: { in: ['ADMIN', 'SUPER_ADMIN'] } } } },
    },
    select: { id: true, email: true },
  });
  if (existingAdmin) {
    return;
  }

  const email = process.env.BOOTSTRAP_ADMIN_EMAIL?.trim().toLowerCase();
  const password = process.env.BOOTSTRAP_ADMIN_PASSWORD ?? '';
  if (!email || !password) {
    console.warn(
      'No admin account yet. Set BOOTSTRAP_ADMIN_EMAIL and BOOTSTRAP_ADMIN_PASSWORD, then restart.',
    );
    return;
  }
  if (password.length < PASSWORD_MIN_LENGTH) {
    throw new Error(
      `BOOTSTRAP_ADMIN_PASSWORD must be at least ${PASSWORD_MIN_LENGTH} characters`,
    );
  }

  const taken = await prisma.user.findUnique({ where: { email } });
  if (taken) {
    throw new Error(
      `BOOTSTRAP_ADMIN_EMAIL ${email} already exists and is not an admin`,
    );
  }

  const name = (process.env.BOOTSTRAP_ADMIN_NAME ?? 'Tavaro Admin').trim();
  const [firstName, ...rest] = name.split(/\s+/);
  const role = await prisma.role.findUniqueOrThrow({
    where: { name: 'SUPER_ADMIN' },
  });
  const organizerName = (
    process.env.BOOTSTRAP_ORGANIZER_NAME ?? 'Tavaro'
  ).trim();
  const organizerSlug = (
    process.env.BOOTSTRAP_ORGANIZER_SLUG ?? 'tavaro'
  )
    .trim()
    .toLowerCase();

  await prisma.$transaction(async (tx) => {
    const admin = await tx.user.create({
      data: {
        email,
        passwordHash: await hash(password, ARGON2_OPTIONS),
        firstName: firstName || 'Tavaro',
        lastName: rest.join(' ') || 'Admin',
        status: 'ACTIVE',
        emailVerifiedAt: new Date(),
        roles: { create: { roleId: role.id } },
      },
    });

    const organizer =
      (await tx.organizer.findFirst({
        where: { status: 'ACTIVE' },
        orderBy: { createdAt: 'asc' },
      })) ??
      (await tx.organizer.create({
        data: {
          ownerUserId: admin.id,
          name: organizerName || 'Tavaro',
          slug: organizerSlug || 'tavaro',
          description: 'Tavaro Experiences',
          status: 'ACTIVE',
        },
      }));

    await tx.organizerMember.upsert({
      where: {
        organizerId_userId: { organizerId: organizer.id, userId: admin.id },
      },
      update: { role: 'OWNER', status: 'ACTIVE', joinedAt: new Date() },
      create: {
        organizerId: organizer.id,
        userId: admin.id,
        role: 'OWNER',
        status: 'ACTIVE',
        joinedAt: new Date(),
      },
    });
  });

  console.log(`Created the first admin account for ${email}`);
}

async function main(): Promise<void> {
  const adapter = new PrismaPg({ connectionString: requiredDatabaseUrl() });
  const prisma = new PrismaClient({ adapter });
  try {
    await seedRoles(prisma);
    await ensureFirstAdmin(prisma);
  } finally {
    await prisma.$disconnect();
  }
}

await main();
