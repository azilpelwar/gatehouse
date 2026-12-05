import type { FastifyBaseLogger } from 'fastify';
import { pool } from '../../db/pool.js';
import * as repo from './repo.js';
import { sendOnce, type AttemptResult, type SendOptions } from './sender.js';

/** Lease on a claimed delivery: longer than the 5 s timeout plus DNS, so a live worker never loses it mid-attempt. */
const LEASE_SECONDS = 30;
const BATCH = 20;
/**
 * Attempts in flight at once per worker. Sends are not awaited between polls, so one receiver that takes the full
 * 5 s timeout never delays other webhooks' deliveries or retries (redteam finding: a slow receiver pushed another
 * webhook's 1 s retry to 5 s). The cap bounds sockets and memory when many receivers hang.
 */
const MAX_IN_FLIGHT = 100;

export type WorkerOptions = SendOptions & {
  retryBaseSeconds: number;
  pollIntervalMs: number;
  log: FastifyBaseLogger;
};

/**
 * Background delivery worker, in the API process (docs/ARCHITECTURE.md). Polls the outbox for due deliveries, leases
 * them (FOR UPDATE SKIP LOCKED), sends each attempt and records it. State lives only in the database, so several
 * instances can run at once and a restart picks up where the last one stopped (SPEC:335, D-060).
 */
export class WebhookWorker {
  private timer: NodeJS.Timeout | undefined;
  private running = false;
  private current: Promise<void> | undefined;
  private readonly inFlight = new Set<Promise<void>>();

  constructor(private readonly opts: WorkerOptions) {}

  start(): void {
    if (this.running) return;
    this.running = true;
    this.schedule(0);
  }

  /** Stops polling and waits for every attempt in flight to be recorded. */
  async stop(): Promise<void> {
    this.running = false;
    clearTimeout(this.timer);
    await this.current;
    await Promise.allSettled([...this.inFlight]);
  }

  private schedule(delayMs: number): void {
    if (!this.running) return;
    this.timer = setTimeout(() => {
      this.current = this.tick().then((more) => this.schedule(more ? 0 : this.opts.pollIntervalMs));
    }, delayMs);
  }

  /**
   * One claim-and-dispatch round. The claimed attempts run in the background (bounded by MAX_IN_FLIGHT); the next
   * poll is not held up by them. True if the batch was full, so there may be more due right now.
   */
  private async tick(): Promise<boolean> {
    try {
      const room = MAX_IN_FLIGHT - this.inFlight.size;
      if (room <= 0) return false;
      const claimed = await this.claim(Math.min(BATCH, room));
      for (const d of claimed) this.dispatch(d);
      return claimed.length === BATCH;
    } catch (err) {
      this.opts.log.error({ err }, 'webhook worker round failed');
      return false;
    }
  }

  /** Recovers lost in-flight attempts, then claims one batch of due deliveries. */
  private async claim(limit: number): Promise<repo.ClaimedDelivery[]> {
    await repo.recoverInFlight(pool, this.opts.retryBaseSeconds);
    return repo.claimDue(pool, limit, LEASE_SECONDS);
  }

  /**
   * Starts one attempt without awaiting it. One delivery failing to record must not abandon the others. If it had
   * started, recovery writes its history row when the lease runs out; if not, the claim was unused and it is
   * simply claimed again.
   */
  private dispatch(d: repo.ClaimedDelivery): Promise<void> {
    const p: Promise<void> = this.process(d)
      .catch((err) => this.opts.log.error({ err }, 'webhook delivery failed to record'))
      .finally(() => this.inFlight.delete(p));
    this.inFlight.add(p);
    return p;
  }

  /** Claims one batch and waits for every attempt in it to be recorded. Returns how many were claimed. */
  async runOnce(): Promise<number> {
    const claimed = await this.claim(BATCH);
    await Promise.allSettled(claimed.map((d) => this.dispatch(d)));
    return claimed.length;
  }

  private async process(d: repo.ClaimedDelivery): Promise<void> {
    if (d.deleted) {
      await repo.cancelDelivery(pool, d);
      return;
    }
    let result: AttemptResult;
    try {
      result = await sendOnce(d.url, d.secret, d.body, this.opts, () => repo.markStarted(pool, d));
    } catch (err) {
      // Thrown before markStarted resolved (e.g. the DB was unreachable): whether it started is read back by the
      // lease-guarded record below, which matches only the row's real state.
      const outcome = { succeeded: false, statusCode: null, error: `internal: ${(err as Error).message}` };
      if (!(await repo.recordAttempt(pool, d, outcome, true, this.opts.retryBaseSeconds))) {
        await repo.recordAttempt(pool, d, outcome, false, this.opts.retryBaseSeconds);
      }
      return;
    }
    if (result.kind === 'lease_lost') {
      this.opts.log.warn({ deliveryId: d.id, attempt: d.attempt }, 'webhook lease lost before sending; not sent');
      return;
    }
    const { outcome, started } = result;
    const recorded = await repo.recordAttempt(pool, d, outcome, started, this.opts.retryBaseSeconds);
    if (!outcome.succeeded) {
      // Never log the URL's query, the body or the secret: only ids and the short reason.
      this.opts.log.warn(
        { deliveryId: d.id, attempt: d.attempt, statusCode: outcome.statusCode, reason: outcome.error, recorded },
        'webhook attempt failed',
      );
    }
  }
}
