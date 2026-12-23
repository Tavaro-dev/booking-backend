import type { SystemRole, UserStatus } from '../../generated/prisma/client.js';

export type AuthUser = {
  id: string;
  email: string;
  firstName: string;
  lastName: string;
  status: UserStatus;
  emailVerifiedAt: Date | null;
  roles: SystemRole[];
  organizerIds: string[];
  sessionId: string;
};
