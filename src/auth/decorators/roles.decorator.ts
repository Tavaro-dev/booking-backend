import { SetMetadata } from '@nestjs/common';
import type { SystemRole } from '../../generated/prisma/client.js';
import { ROLES_KEY } from '../auth.constants.js';

export const Roles = (...roles: SystemRole[]) => SetMetadata(ROLES_KEY, roles);
