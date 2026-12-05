import { createHmac } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import type { LookupFunction } from 'node:net';
import { checkWebhookUrl, type ResolvedAddress, type Resolver } from './ssrf.js';

export type SendOutcome = { succeeded: boolean; statusCode: number | null; error: string | null };

export type SendOptions = { allowedHosts: string[]; resolve: Resolver; timeoutMs: number };

/** `sha256=` + hex HMAC-SHA256(secret, `${timestamp}.${body}`) (SPEC:332). */
export function sign(secret: string, timestamp: string, body: string): string {
  return `sha256=${createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`;
}

/** A lookup that always answers with the vetted address: the connection can't be steered by a second DNS answer. */
function pinnedLookup(addr: ResolvedAddress): LookupFunction {
  return ((_hostname: string, options: { all?: boolean }, callback: (...args: unknown[]) => void) => {
    if (options?.all) callback(null, [{ address: addr.address, family: addr.family }]);
    else callback(null, addr.address, addr.family);
  }) as unknown as LookupFunction;
}

const EXPIRED = Symbol('deadline expired');

/** Resolves to the promise's value, or EXPIRED once `deadline` (epoch ms) passes. A late value is ignored. */
async function beforeDeadline<T>(promise: Promise<T>, deadline: number): Promise<T | typeof EXPIRED> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) return EXPIRED;
  let timer: NodeJS.Timeout | undefined;
  const expiry = new Promise<typeof EXPIRED>((r) => {
    timer = setTimeout(() => r(EXPIRED), remaining);
  });
  try {
    return await Promise.race([promise, expiry]);
  } finally {
    clearTimeout(timer);
  }
}

export type AttemptResult =
  /** `started`: beforeConnect ran and accepted, so the attempt was persisted as in flight before connecting. */
  | { kind: 'done'; started: boolean; outcome: SendOutcome }
  /** beforeConnect refused (lease lost): nothing was sent and nothing may be recorded. */
  | { kind: 'lease_lost' };

const expired = (stage: string): SendOutcome => ({ succeeded: false, statusCode: null, error: `timeout (${stage})` });

/**
 * One delivery attempt (SPEC:330–335). One deadline of `timeoutMs` (5 s) covers everything: the delivery-time URL
 * check and its DNS lookup, `beforeConnect`, connecting, and receiving the response headers. If DNS uses up the budget
 * no connection is started, and a DNS answer arriving after the deadline is ignored. Then connects to the vetted
 * address, never follows redirects, and counts only a 2xx as success.
 *
 * `beforeConnect` runs after the URL check and before the socket opens (the worker persists "attempt started" there).
 */
export async function sendOnce(
  url: string,
  secret: string,
  body: string,
  opts: SendOptions,
  beforeConnect?: () => Promise<boolean>,
): Promise<AttemptResult> {
  const deadline = Date.now() + opts.timeoutMs;

  const check = await beforeDeadline(checkWebhookUrl(url, opts.allowedHosts, opts.resolve, true), deadline);
  if (check === EXPIRED) return { kind: 'done', started: false, outcome: expired('dns') };
  if (!check.ok) {
    return {
      kind: 'done',
      started: false,
      outcome: { succeeded: false, statusCode: null, error: `blocked: ${check.reason}` },
    };
  }
  if (Date.now() >= deadline) return { kind: 'done', started: false, outcome: expired('dns') };

  if (beforeConnect && !(await beforeConnect())) return { kind: 'lease_lost' };
  const started = beforeConnect !== undefined;
  const remaining = deadline - Date.now();
  if (remaining <= 0) return { kind: 'done', started, outcome: expired('before connect') };

  const target = check.addresses[0]!;
  const timestamp = Math.floor(Date.now() / 1000).toString();
  const headers = {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(body).toString(),
    'user-agent': 'Gatehouse-Webhooks/1.0',
    'x-gatehouse-timestamp': timestamp,
    'x-gatehouse-signature': sign(secret, timestamp, body),
  };
  const transport = check.url.protocol === 'https:' ? https : http;

  const outcome = await new Promise<SendOutcome>((resolve) => {
    let settled = false;
    let req: http.ClientRequest | undefined;
    const finish = (o: SendOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      req?.destroy();
      resolve(o);
    };
    const timer = setTimeout(() => finish(expired('http')), remaining);
    try {
      req = transport.request(check.url, {
        method: 'POST',
        headers,
        agent: false, // no pooled sockets: each attempt connects to its own vetted address
        // Only the address changes: `host` stays the URL's hostname, so the Host header, SNI and TLS certificate check
        // still use the name.
        lookup: pinnedLookup(target),
      });
    } catch (err) {
      finish({ succeeded: false, statusCode: null, error: `connection: ${(err as Error).message}` });
      return;
    }
    req.on('response', (res) => {
      res.resume();
      // Node accepts any 3-digit status (999, 099). Outside 100–599 is not real HTTP: a failure with no status.
      const raw = res.statusCode;
      const status = raw !== undefined && raw >= 100 && raw <= 599 ? raw : null;
      const ok = status !== null && status >= 200 && status < 300;
      // 3xx is a failure and is not followed (SPEC:334): http.request never follows redirects.
      finish({ succeeded: ok, statusCode: status, error: ok ? null : `http ${raw}` });
    });
    req.on('error', (err) => finish({ succeeded: false, statusCode: null, error: `connection: ${err.message}` }));
    req.end(body);
  });
  return { kind: 'done', started, outcome };
}
