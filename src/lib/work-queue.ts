import { errors } from './errors.js';

export const BUSY_MESSAGE = 'Server is busy, try again shortly';

/**
 * Bounded concurrency for CPU-heavy work (scrypt, D-057). At most `concurrency` jobs run; at most `maxWaiting` wait.
 * A job beyond that is rejected at once with 429 rate_limited instead of queueing without limit, which keeps the
 * worst-case wait (and so the time a login attempt stays pending) short. Per process; holds no shared data.
 */
export class WorkQueue {
  private running = 0;
  private readonly waiting: (() => void)[] = [];

  constructor(
    readonly concurrency: number,
    readonly maxWaiting: number,
  ) {}

  async run<T>(job: () => Promise<T>): Promise<T> {
    if (this.running >= this.concurrency) {
      if (this.waiting.length >= this.maxWaiting) {
        throw errors.rateLimited(BUSY_MESSAGE);
      }
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    } else {
      this.running++;
    }
    try {
      return await job();
    } finally {
      // Hand the slot straight to the next waiter (`running` stays the same), or free it.
      const next = this.waiting.shift();
      if (next) {
        next();
      } else {
        this.running--;
      }
    }
  }
}
