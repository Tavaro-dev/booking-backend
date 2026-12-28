import { ConfigService } from '@nestjs/config';
import {
  type OnGatewayConnection,
  type OnGatewayDisconnect,
  WebSocketGateway,
} from '@nestjs/websockets';
import { timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { WebSocket } from 'ws';
import { SkipThrottle } from '@nestjs/throttler';
import { Public } from '../auth/decorators/public.decorator.js';
import { TokenService } from '../auth/token.service.js';
import type { AuthUser } from '../auth/types/auth-user.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { GateLiveService } from './gate-live.service.js';
import { GateService } from './gate.service.js';

type LiveSocket = WebSocket & {
  user?: AuthUser;
  slotId?: string;
  stop?: () => void;
  watch?: ReturnType<typeof setInterval>;
  pending?: unknown[];
};

@Public()
@SkipThrottle()
@WebSocketGateway({ path: '/api/v1/store/gate/live' })
export class GateLiveGateway
  implements OnGatewayConnection, OnGatewayDisconnect
{
  constructor(
    private readonly live: GateLiveService,
    private readonly store: GateService,
    private readonly tokens: TokenService,
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
  ) {}

  handleConnection(client: LiveSocket, request: IncomingMessage): void {
    client.pending = [];
    client.on('message', (raw: unknown) => {
      if (!client.user) {
        client.pending?.push(raw);
        return;
      }
      void this.onMessage(client, raw);
    });
    void this.open(client, request);
  }

  handleDisconnect(client: LiveSocket): void {
    client.stop?.();
    if (client.watch) clearInterval(client.watch);
  }

  private async open(client: LiveSocket, request: IncomingMessage) {
    try {
      if (!this.bffAllowed(request)) {
        client.close(4401, 'This API is only available to Tavaro apps');
        return;
      }
      const user = await this.staffFrom(request);
      this.store.requireGate(user);
      client.user = user;
      const queued = client.pending ?? [];
      client.pending = [];
      for (const raw of queued) void this.onMessage(client, raw);
      client.watch = setInterval(() => {
        void this.keepAlive(client);
      }, 30_000);
    } catch {
      client.close(4401, 'Authentication required');
    }
  }

  private async onMessage(client: LiveSocket, raw: unknown) {
    if (!client.user) {
      client.close(4401, 'Authentication required');
      return;
    }
    let slotId = '';
    try {
      const text =
        typeof raw === 'string'
          ? raw
          : Buffer.isBuffer(raw)
            ? raw.toString()
            : Array.isArray(raw)
              ? Buffer.concat(raw).toString()
              : '';
      const body = JSON.parse(text) as { slotId?: unknown };
      slotId = typeof body.slotId === 'string' ? body.slotId : '';
    } catch {
      client.close(4400, 'Send a date to watch');
      return;
    }
    if (!/^[0-9a-f-]{36}$/i.test(slotId)) {
      client.close(4400, 'Send a date to watch');
      return;
    }
    const [slot] = await this.store.listGateSlots(client.user, slotId).catch(() => []);
    if (!slot) {
      client.close(4404, 'That date is not open');
      return;
    }
    client.stop?.();
    client.slotId = slotId;
    client.stop = this.live.subscribe(slotId, (message) => {
      if (client.readyState === client.OPEN) {
        client.send(JSON.stringify(message));
      }
    });
    client.send(
      JSON.stringify({
        type: 'count',
        arrived: slot.arrived,
        sold: slot.sold,
        listed: slot.listed,
        listArrived: slot.listArrived,
      }),
    );
  }

  private async keepAlive(client: LiveSocket) {
    if (!client.user) return;
    try {
      await this.staffFromSession(client.user.sessionId, client.user.id);
    } catch {
      client.close(4401, 'Authentication required');
    }
  }

  private bffAllowed(request: IncomingMessage): boolean {
    const expected = this.config.get<string>('BFF_INTERNAL_KEY');
    if (!expected) return true;
    const given = String(request.headers['x-bff-key'] ?? '');
    const a = Buffer.from(given);
    const b = Buffer.from(expected);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  private async staffFrom(request: IncomingMessage): Promise<AuthUser> {
    const header = String(request.headers.authorization ?? '');
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    if (!token) {
      throw new Error('Authentication required');
    }
    const claims = await this.tokens.verifyAccessToken(token);
    return this.staffFromSession(claims.sid, claims.sub);
  }

  private async staffFromSession(sessionId: string, userId: string): Promise<AuthUser> {
    const session = await this.prisma.authSession.findUnique({
      where: { id: sessionId },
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
      session.userId !== userId ||
      session.revokedAt ||
      session.expiresAt.getTime() <= Date.now() ||
      session.user.status === 'DEACTIVATED'
    ) {
      throw new Error('Invalid or expired token');
    }
    const organizerIds = new Set<string>([
      ...session.user.organizerMemberships.map((row) => row.organizerId),
      ...session.user.ownedOrganizers.map((row) => row.id),
    ]);
    const user: AuthUser = {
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
    this.store.requireGate(user);
    return user;
  }
}
