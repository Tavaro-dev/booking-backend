import {
  Inject,
  Injectable,
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import type { Redis } from 'ioredis';
import { REDIS } from '../infrastructure/redis/redis.constants.js';

export type GateCountMessage = {
  type: 'count';
  arrived: number;
  sold: number;
  listed: number;
  listArrived: number;
};

export type GateArrivalsMessage = {
  type: 'arrivals';
  tickets: string[];
  arrived: boolean;
};

export type GateLiveMessage = GateCountMessage | GateArrivalsMessage;

type Listener = (message: GateLiveMessage) => void;

const CHANNEL = 'booking-gate-live';

@Injectable()
export class GateLiveService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(GateLiveService.name);
  private readonly listeners = new Map<string, Set<Listener>>();
  private subscriber: Redis | undefined;

  constructor(@Inject(REDIS) private readonly redis: Redis) {}

  async onModuleInit(): Promise<void> {
    try {
      this.subscriber = this.redis.duplicate();
      this.subscriber.on('error', (error: Error) => {
        this.logger.warn(`Gate live Redis subscriber: ${error.message}`);
      });
      await this.subscriber.subscribe(CHANNEL);
      this.subscriber.on('message', (_channel, payload) => {
        this.receive(payload);
      });
    } catch (error) {
      this.logger.warn(
        `Gate live Redis fan-out is off: ${error instanceof Error ? error.message : 'unknown'}`,
      );
    }
  }

  async onModuleDestroy(): Promise<void> {
    if (!this.subscriber) return;
    await this.subscriber.quit().catch(() => {
      this.subscriber?.disconnect();
    });
  }

  subscribe(slotId: string, listener: Listener): () => void {
    const set = this.listeners.get(slotId) ?? new Set<Listener>();
    set.add(listener);
    this.listeners.set(slotId, set);
    return () => {
      set.delete(listener);
      if (!set.size) this.listeners.delete(slotId);
    };
  }

  async publish(slotId: string, messages: GateLiveMessage[]): Promise<void> {
    if (!messages.length) return;
    const payload = JSON.stringify({ slotId, messages });
    try {
      await this.redis.publish(CHANNEL, payload);
    } catch {
      this.deliver(slotId, messages);
    }
  }

  private receive(payload: string) {
    try {
      const row = JSON.parse(payload) as {
        slotId?: unknown;
        messages?: unknown;
      };
      if (typeof row.slotId !== 'string' || !Array.isArray(row.messages)) return;
      const messages = row.messages.filter(isLiveMessage);
      this.deliver(row.slotId, messages);
    } catch {
      // A bad fan-out payload is ignored; the 15s poll still updates the gate.
    }
  }

  private deliver(slotId: string, messages: GateLiveMessage[]) {
    const set = this.listeners.get(slotId);
    if (!set) return;
    for (const message of messages) {
      for (const listener of set) listener(message);
    }
  }
}

function isLiveMessage(value: unknown): value is GateLiveMessage {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  if (row.type === 'count') {
    return (
      typeof row.arrived === 'number' &&
      typeof row.sold === 'number' &&
      typeof row.listed === 'number' &&
      typeof row.listArrived === 'number'
    );
  }
  if (row.type === 'arrivals') {
    return (
      Array.isArray(row.tickets) &&
      row.tickets.every((id) => typeof id === 'string') &&
      typeof row.arrived === 'boolean'
    );
  }
  return false;
}
