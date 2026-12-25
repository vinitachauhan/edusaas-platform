import { EventEmitter } from 'node:events';
import { Logger, type OnApplicationShutdown } from '@nestjs/common';
import type { Redis } from 'ioredis';

const CHANNEL = 'eds:transport:live';

/** One live update about a trip: a new position, a stop reached, or the trip ending. */
export type LiveEvent =
  | {
      type: 'position';
      tripId: string;
      latitude: number;
      longitude: number;
      speedKmh: number | null;
      heading: number | null;
      recordedAt: string;
      /** When the server accepted the fix; the stream's latency is measured from here. */
      acceptedAt: string;
    }
  | { type: 'stop'; tripId: string; stopId: string; kind: 'arrived' | 'departed'; at: string }
  | { type: 'status'; tripId: string; status: 'running' | 'completed' | 'cancelled'; at: string };

/**
 * Fans live trip updates out to the open streams (ADR 0014 section 2). In one process
 * an event goes straight to its listeners. With Redis, every API instance publishes
 * to one channel and each delivers to the streams it holds, so a parent connected to
 * any instance sees a fix posted to any other.
 */
export class LiveHub implements OnApplicationShutdown {
  private readonly logger = new Logger('LiveHub');
  private readonly local = new EventEmitter();
  private readonly sub: Redis | null;

  constructor(private readonly redis: Redis | null) {
    this.local.setMaxListeners(0);
    this.sub = redis ? redis.duplicate() : null;
    if (this.sub) {
      this.sub.subscribe(CHANNEL).catch((e: Error) => this.logger.error(e.message));
      this.sub.on('message', (_channel: string, message: string) => {
        try {
          const { key, event } = JSON.parse(message) as { key: string; event: LiveEvent };
          this.local.emit(key, event);
        } catch {
          // A malformed message is dropped; the next fix carries the full position again.
        }
      });
    }
  }

  publish(tenantId: string, event: LiveEvent) {
    const key = `${tenantId}:${event.tripId}`;
    if (!this.redis) {
      this.local.emit(key, event);
      return;
    }
    // If Redis is unavailable, listeners on this instance still get the event.
    this.redis
      .publish(CHANNEL, JSON.stringify({ key, event }))
      .catch(() => this.local.emit(key, event));
  }

  /** Listens to one trip; returns the function that stops listening. */
  subscribe(tenantId: string, tripId: string, fn: (e: LiveEvent) => void): () => void {
    const key = `${tenantId}:${tripId}`;
    this.local.on(key, fn);
    return () => this.local.off(key, fn);
  }

  listeners(tenantId: string, tripId: string) {
    return this.local.listenerCount(`${tenantId}:${tripId}`);
  }

  async onApplicationShutdown() {
    await this.sub?.quit().catch(() => undefined);
  }
}
