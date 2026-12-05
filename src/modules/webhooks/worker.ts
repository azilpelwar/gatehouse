import type { FastifyBaseLogger } from 'fastify';
import { pool } from '../../db/pool.js';
import * as repo from './repo.js';
import { sendOnce, type AttemptResult, type SendOptions } from './sender.js';

/** Lease on a claimed delivery: longer than the 5 s timeout plus DNS, so a live worker never loses it mid-attempt. */
const LEASE_SECONDS = 30;
const BATCH = 20;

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

  constructor(private readonly opts: WorkerOptions) {}

  start(): void {
    if (this.running) return;
    this.running = true;
    this.schedule(0);
  }

  /** Stops polling and waits for the batch in flight to be recorded. */
  async stop(): Promise<void> {
    this.running = false;
    clearTimeout(this.timer);
    await this.current;
  }

  private schedule(delayMs: number): void {
    if (!this.running) return;
    this.timer = setTimeout(() => {
      this.current = this.tick().then((more) => this.schedule(more ? 0 : this.opts.pollIntervalMs));
    }, delayMs);
  }

  /** One claim-and-send round. True if the batch was full, so there may be more due right now. */
  private async tick(): Promise<boolean> {
    try {
      return (await this.runOnce()) === BATCH;
    } catch (err) {
      this.opts.log.error({ err }, 'webhook worker round failed');
      return false;
    }
  }

  /** Recovers lost in-flight attempts, then claims and processes one batch. Returns how many were claimed. */
  async runOnce(): Promise<number> {
    await repo.recoverInFlight(pool, this.opts.retryBaseSeconds);
    const claimed = await repo.claimDue(pool, BATCH, LEASE_SECONDS);
    // One delivery failing to record must not abandon the others. If it had started, recovery writes its history
    // row when the lease runs out; if not, the claim was unused and it is simply claimed again.
    const results = await Promise.allSettled(claimed.map((d) => this.process(d)));
    for (const r of results) {
      if (r.status === 'rejected') this.opts.log.error({ err: r.reason }, 'webhook delivery failed to record');
    }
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
