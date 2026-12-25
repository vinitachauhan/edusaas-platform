import { Injectable, Logger, type INestApplication } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';

/**
 * Zero-downtime deploys (ADR 0015 section 6). On SIGTERM a task stops being
 * "ready" (the load balancer stops sending it new requests), keeps serving what
 * it already has for the drain period, asks keep-alive clients to reconnect
 * elsewhere, then closes once in-flight requests finish.
 */
@Injectable()
export class Lifecycle {
  draining = false;
  private inFlight = 0;
  private idle: (() => void)[] = [];

  /** Express middleware: counts requests and closes keep-alive connections while draining. */
  readonly track = (_req: Request, res: Response, next: NextFunction) => {
    this.inFlight++;
    if (this.draining) res.setHeader('connection', 'close');
    res.once('close', () => {
      this.inFlight--;
      if (this.inFlight === 0) for (const f of this.idle.splice(0)) f();
    });
    next();
  };

  get active() {
    return this.inFlight;
  }

  /** Resolves when no request is in flight (or after `maxMs`). */
  settled(maxMs: number): Promise<boolean> {
    if (this.inFlight === 0) return Promise.resolve(true);
    return new Promise((resolve) => {
      const t = setTimeout(() => resolve(false), maxMs);
      t.unref();
      this.idle.push(() => {
        clearTimeout(t);
        resolve(true);
      });
    });
  }
}

/**
 * Drain, then close. `drainMs` should cover the load balancer's health-check
 * interval times its unhealthy threshold, so no new request arrives after close.
 */
export async function gracefulShutdown(
  app: INestApplication,
  opts: { drainMs: number; maxWaitMs: number; signal?: string },
) {
  const logger = new Logger('Shutdown');
  const life = app.get(Lifecycle);
  life.draining = true;
  logger.log(`${opts.signal ?? 'shutdown'}: not ready; draining for ${opts.drainMs} ms`);
  await new Promise((r) => setTimeout(r, opts.drainMs));
  const clean = await life.settled(opts.maxWaitMs);
  if (!clean) logger.warn(`${life.active} requests still running after ${opts.maxWaitMs} ms`);
  await app.close();
  logger.log('closed');
}
