export const SYSTEM_ROLES = [
  'CUSTOMER',
  'ORGANIZER',
  'ORGANIZER_STAFF',
  'GATE_STAFF',
  'ADMIN',
  'SUPER_ADMIN',
] as const;

export type SystemRoleName = (typeof SYSTEM_ROLES)[number];

export const PERMISSIONS = [
  ['events.public.read', 'Browse published events'],
  ['events.manage', 'Create and update organizer events'],
  ['organizer.manage', 'Manage organizer profile and staff'],
  ['bookings.create', 'Create ticket bookings'],
  ['bookings.read.own', 'View own bookings and tickets'],
  ['tickets.scan', 'Scan and check in tickets'],
  ['admin.users', 'Manage platform users'],
  ['admin.organizers', 'Manage organizers'],
  ['admin.reports', 'View platform reports'],
] as const;

export const ROLE_PERMISSIONS: Record<SystemRoleName, readonly string[]> = {
  CUSTOMER: ['events.public.read', 'bookings.create', 'bookings.read.own'],
  ORGANIZER: [
    'events.public.read',
    'events.manage',
    'organizer.manage',
    'bookings.read.own',
  ],
  ORGANIZER_STAFF: ['events.public.read', 'events.manage'],
  GATE_STAFF: ['tickets.scan'],
  ADMIN: [
    'events.public.read',
    'admin.users',
    'admin.organizers',
    'admin.reports',
  ],
  SUPER_ADMIN: PERMISSIONS.map(([code]) => code),
};
