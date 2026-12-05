import type { FastifyBaseLogger } from 'fastify';
import { pool } from '../../db/pool.js';
import * as repo from './repo.js';
import { expireOverdueOrder } from './service.js';

/** Overdue orders handled per round; a full batch means there may be more right now. */
const BATCH = 100;
/** Idempotency keys older than 48 h are purged at most this often (D-031). */
const PURGE_INTERVAL_MS = 60_000;

/** `holdSeconds`: hold of orders created by waitlist promotions on expiry (ORDER_HOLD_SECONDS). */
export type SweeperOptions = { intervalMs: number; holdSeconds: number; log: FastifyBaseLogger };

/**
 * Expiry sweeper, in the API process (docs/API.md "Expiry"). Each round finds pending orders past `expires_at` and
 * expires each in its own transaction with the full lock order (L2 share → L3 all its types → L4 order, D-049,
 * D-053), re-checking status and deadline under the locks, so a pay or cancel that got there first wins. State lives
 * only in the database: several instances can run at once and a restart loses nothing.
 */
export class OrderSweeper {
  private timer: NodeJS.Timeout | undefined;
  private running = false;
  private current: Promise<void> | undefined;
  private lastPurge = 0;
  private lastFound = 0;
  private lastExpired = 0;

  constructor(private readonly opts: SweeperOptions) {}

  start(): void {
    if (this.running) return;
    this.running = true;
    this.schedule(0);
  }

  /** Stops sweeping and waits for the round in flight. */
  async stop(): Promise<void> {
    this.running = false;
    clearTimeout(this.timer);
    await this.current;
  }

  private schedule(delayMs: number): void {
    if (!this.running) return;
    this.timer = setTimeout(() => {
      this.current = this.tick().then((more) => this.schedule(more ? 0 : this.opts.intervalMs));
    }, delayMs);
  }

  /** One round; errors are logged, never thrown. True if the batch was full. */
  private async tick(): Promise<boolean> {
    try {
      await this.runOnce();
      // Run again at once only if a full batch was found AND all of it expired: a batch that keeps failing
      // (or racing other writers) waits for the next interval instead of spinning.
      return this.lastFound === BATCH && this.lastExpired === BATCH;
    } catch (err) {
      this.opts.log.error({ err }, 'order sweeper round failed');
      return false;
    }
  }

  /** Expires one batch of overdue orders (and purges old idempotency keys, at most once a minute). Returns how many. */
  async runOnce(): Promise<number> {
    await this.purgeKeys();
    const ids = await repo.findOverdueOrderIds(pool, BATCH);
    this.lastFound = ids.length;
    let expired = 0;
    // One at a time: each holds a connection and row locks; one failing must not stop the others.
    for (const id of ids) {
      try {
        if (await expireOverdueOrder(id, this.opts.holdSeconds)) expired++;
      } catch (err) {
        this.opts.log.error({ err, orderId: id }, 'order expiry failed');
      }
    }
    this.lastExpired = expired;
    return expired;
  }

  private async purgeKeys(): Promise<void> {
    const now = Date.now();
    if (now - this.lastPurge < PURGE_INTERVAL_MS) return;
    this.lastPurge = now;
    try {
      await repo.purgeIdempotencyKeys(pool);
    } catch (err) {
      this.opts.log.error({ err }, 'idempotency key purge failed');
    }
  }
}
