import type { Redis } from 'ioredis';
import { MemoryRateLimiter, type RateLimiter, type RateLimitResult } from '@edusaas/http';

export { MemoryRateLimiter, type RateLimiter, type RateLimitResult };
export const RATE_LIMITER = Symbol('RATE_LIMITER');

/** Shared across API instances. */
export class RedisRateLimiter implements RateLimiter {
  constructor(private readonly redis: Redis) {}

  async hit(key: string, limit: number, windowSeconds: number): Promise<RateLimitResult> {
    const k = `rl:${key}`;
    const results = await this.redis.multi().incr(k).expire(k, windowSeconds, 'NX').ttl(k).exec();
    const count = Number(results?.[0]?.[1] ?? 0);
    const ttl = Number(results?.[2]?.[1] ?? windowSeconds);
    return { allowed: count <= limit, retryAfterSeconds: ttl > 0 ? ttl : windowSeconds };
  }
}
