// Shared helpers for the red-team probes: HTTP client, reporting, fixtures, a webhook receiver and file builders.
// Black-box only: everything goes over HTTP against BASE_URL.
import { createServer } from 'node:http';
import { randomBytes, createHmac } from 'node:crypto';
import { crc32, deflateSync } from 'node:zlib';

export const BASE = (process.env.BASE_URL || 'http://localhost:8080').replace(/\/$/, '');
export const HOLD_SECONDS = Number(process.env.ORDER_HOLD_SECONDS || 600);
export const RETRY_BASE_SECONDS = Number(process.env.WEBHOOK_RETRY_BASE_SECONDS || 2);
/** Hostname the app uses to reach this machine (must be in the app's WEBHOOK_ALLOWED_HOSTS). */
export const RECEIVER_HOST = process.env.RECEIVER_HOST || 'host.docker.internal';

// ---------------------------------------------------------------------------------------------------------------
// Reporting
// ---------------------------------------------------------------------------------------------------------------
export const counts = { pass: 0, fail: 0, skip: 0 };
export const failures = [];

/** Report lines go straight to stdout: this is CLI output, not app logging (the API logs through pino). */
const out = (line) => process.stdout.write(`${line}\n`);

function fmt(v) {
  if (v === undefined) return 'undefined';
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  return s.length > 160 ? s.slice(0, 157) + '...' : s;
}

/** One line per probe: `PASS|FAIL  <probe>  expected <x> (SPEC.md:<line>)  got <y>`. */
export function report(ok, probe, expected, spec, got) {
  const tag = ok ? 'PASS' : 'FAIL';
  counts[ok ? 'pass' : 'fail']++;
  const line = `${tag}  ${probe}  expected ${fmt(expected)} (${spec})  got ${fmt(got)}`;
  out(line);
  if (!ok) failures.push(line);
}

export function skip(probe, why) {
  counts.skip++;
  out(`SKIP  ${probe}  ${why}`);
}

export function info(probe, value) {
  out(`INFO  ${probe}  ${fmt(value)}`);
}

/** Expect a status code and, for errors, an exact error code. */
export function expectStatus(res, status, code, probe, spec) {
  const got = `${res.status}${res.json?.error?.code ? ' ' + res.json.error.code : ''}`;
  const ok = res.status === status && (code === undefined || res.json?.error?.code === code);
  report(ok, probe, `${status}${code ? ' ' + code : ''}`, spec, got);
  return ok;
}

export function expectEq(actual, expected, probe, spec) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  report(ok, probe, expected, spec, actual);
  return ok;
}

export function expectTrue(cond, probe, expected, spec, got) {
  report(Boolean(cond), probe, expected, spec, got);
  return Boolean(cond);
}

/** Every non-2xx body must be exactly {"error": {"code", "message"}} (SPEC:48–52). */
export function expectErrorShape(res, probe) {
  const e = res.json;
  const ok =
    e &&
    Object.keys(e).length === 1 &&
    e.error &&
    typeof e.error.code === 'string' &&
    typeof e.error.message === 'string' &&
    Object.keys(e.error).sort().join(',') === 'code,message' &&
    (res.headers.get('content-type') || '').startsWith('application/json');
  report(Boolean(ok), probe, '{"error":{"code","message"}} as application/json', 'SPEC.md:48-52', fmt(res.text));
}

// ---------------------------------------------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------------------------------------------
/**
 * fetch wrapper. opts: token, body (object → JSON), raw (Buffer/string sent as-is), headers, contentType, key
 * (Idempotency-Key), timeoutMs. Returns { status, headers, text, json, ms }.
 */
export async function req(method, path, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  if (opts.key !== undefined) headers['idempotency-key'] = opts.key;
  let body;
  if (opts.raw !== undefined) {
    body = opts.raw;
    if (opts.contentType !== null) headers['content-type'] = opts.contentType ?? 'application/json';
  } else if (opts.body !== undefined) {
    body = JSON.stringify(opts.body);
    headers['content-type'] = opts.contentType ?? 'application/json';
  }
  const t0 = performance.now();
  const res = await fetch(BASE + path, {
    method,
    headers,
    body,
    redirect: 'manual',
    signal: AbortSignal.timeout(opts.timeoutMs ?? 20000),
  });
  const ms = performance.now() - t0;
  const buf = Buffer.from(await res.arrayBuffer());
  const text = buf.toString('utf8');
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { status: res.status, headers: res.headers, text, json, buf, ms };
}

export const get = (path, opts) => req('GET', path, opts);
export const post = (path, body, opts = {}) => req('POST', path, { ...opts, body });
export const patch = (path, body, opts = {}) => req('PATCH', path, { ...opts, body });
export const del = (path, opts) => req('DELETE', path, opts);
export const put = (path, opts) => req('PUT', path, opts);

export const uuid = () => crypto.randomUUID();
export const rand = (n = 6) => randomBytes(n).toString('hex');
export const key = () => `rt-${rand(8)}`;
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------------------------------------------
// Fixtures (all through the public API)
// ---------------------------------------------------------------------------------------------------------------
export const PASSWORD = 'correct horse battery staple';

export async function register(prefix = 'u', overrides = {}) {
  const body = {
    email: `${prefix}-${rand(8)}@redteam.example`,
    password: PASSWORD,
    name: `RT ${prefix}`,
    ...overrides,
  };
  const res = await post('/api/auth/register', body);
  if (res.status !== 201) throw new Error(`register failed: ${res.status} ${res.text}`);
  return { ...res.json, email: body.email, password: body.password, token: res.json.token, user: res.json.user };
}

export async function createOrg(token, overrides = {}) {
  const res = await post('/api/orgs', { name: `RT Org ${rand(4)}`, slug: `rt-${rand(8)}`, ...overrides }, { token });
  if (res.status !== 201) throw new Error(`createOrg failed: ${res.status} ${res.text}`);
  return res.json.org;
}

export async function addMember(token, orgId, email, role) {
  const res = await post(`/api/orgs/${orgId}/members`, { email, role }, { token });
  if (res.status !== 201) throw new Error(`addMember failed: ${res.status} ${res.text}`);
  return res.json;
}

export const FUTURE_EVENT = {
  timezone: 'America/Toronto',
  starts_at_local: '2027-06-01T19:00',
  ends_at_local: '2027-06-01T22:00',
};

export async function createEvent(token, orgId, overrides = {}) {
  const res = await post(
    `/api/orgs/${orgId}/events`,
    { title: `RT Event ${rand(4)}`, description: 'red team', ...FUTURE_EVENT, ...overrides },
    { token },
  );
  if (res.status !== 201) throw new Error(`createEvent failed: ${res.status} ${res.text}`);
  return res.json.event;
}

export async function createTicketType(token, orgId, eventId, overrides = {}) {
  const res = await post(
    `/api/orgs/${orgId}/events/${eventId}/ticket-types`,
    { name: `General ${rand(3)}`, price_cents: 2500, quantity: 100, ...overrides },
    { token },
  );
  if (res.status !== 201) throw new Error(`createTicketType failed: ${res.status} ${res.text}`);
  return res.json.ticket_type;
}

export async function publish(token, orgId, eventId) {
  const res = await post(`/api/orgs/${orgId}/events/${eventId}/publish`, undefined, { token });
  if (res.status !== 200) throw new Error(`publish failed: ${res.status} ${res.text}`);
  return res.json.event;
}

/** JSON equality ignoring key order (replayed responses come back from storage with keys reordered). */
export function canon(v) {
  if (typeof v === 'string') {
    try {
      v = JSON.parse(v);
    } catch {
      return v;
    }
  }
  const walk = (x) =>
    Array.isArray(x)
      ? x.map(walk)
      : x && typeof x === 'object'
        ? Object.fromEntries(
            Object.keys(x)
              .sort()
              .map((k) => [k, walk(x[k])]),
          )
        : x;
  return JSON.stringify(walk(v));
}
export const sameJson = (a, b) => canon(a) === canon(b);

/** A staff member of the fixture org who is added as staff to every org `publishedEvent` creates. */
let defaultStaff = null;
export function setDefaultStaff(user) {
  defaultStaff = user;
}

/** Org + published event + one ticket type, owned by `owner` (plus the default staff member, if set). */
export async function publishedEvent(owner, ttOverrides = {}, eventOverrides = {}) {
  const org = await createOrg(owner.token);
  if (defaultStaff) await addMember(owner.token, org.id, defaultStaff.email, 'staff');
  const event = await createEvent(owner.token, org.id, eventOverrides);
  const tt = await createTicketType(owner.token, org.id, event.id, ttOverrides);
  await publish(owner.token, org.id, event.id);
  return { org, event, tt };
}

export async function createOrder(token, eventId, items, k = key()) {
  return post(`/api/events/${eventId}/orders`, { items }, { token, key: k });
}

export async function payOrder(token, orderId, card = '4242424242424242') {
  return post(`/api/orders/${orderId}/pay`, { card_number: card }, { token });
}

/** Buy and pay `qty` tickets of `tt` for `buyer`. Returns { order, tickets }. */
export async function buyPaid(buyer, eventId, ttId, qty = 1) {
  const o = await createOrder(buyer.token, eventId, [{ ticket_type_id: ttId, quantity: qty }]);
  if (o.status !== 201) throw new Error(`buy failed: ${o.status} ${o.text}`);
  if (o.json.order.status === 'paid') return o.json;
  const p = await payOrder(buyer.token, o.json.order.id);
  if (p.status !== 200) throw new Error(`pay failed: ${p.status} ${p.text}`);
  return p.json;
}

// ---------------------------------------------------------------------------------------------------------------
// Webhook receiver (runs on this machine; the app reaches it as http://RECEIVER_HOST:port)
// ---------------------------------------------------------------------------------------------------------------
export async function startReceiver() {
  const hits = [];
  const failOnce = new Set();
  const server = createServer((request, response) => {
    const chunks = [];
    request.on('data', (c) => chunks.push(c));
    request.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const hit = { path: request.url, method: request.method, headers: request.headers, raw, at: Date.now() };
      let body;
      try {
        body = JSON.parse(raw);
      } catch {
        body = undefined;
      }
      hit.body = body;
      hits.push(hit);
      const [path] = request.url.split('?');
      if (path.startsWith('/fail-once/')) {
        if (!failOnce.has(path)) {
          failOnce.add(path);
          response.writeHead(500).end('nope');
          return;
        }
        response.writeHead(200).end('ok');
        return;
      }
      if (path.startsWith('/redirect/')) {
        response.writeHead(302, { location: `http://${RECEIVER_HOST}:${port}/redirected${path.slice(9)}` }).end();
        return;
      }
      if (path.startsWith('/slow/')) {
        setTimeout(() => response.writeHead(200).end('late'), 7000);
        return;
      }
      if (path.startsWith('/always-fail/')) {
        response.writeHead(503).end('down');
        return;
      }
      response.writeHead(200, { 'content-type': 'text/plain' }).end('ok');
    });
  });
  await new Promise((resolve) => server.listen(Number(process.env.RECEIVER_PORT || 0), '0.0.0.0', resolve));
  const port = server.address().port;
  const url = (path) => `http://${RECEIVER_HOST}:${port}${path}`;
  const hitsFor = (path) => hits.filter((h) => h.path === path);
  /** Wait until `pred(hits)` is true or timeout. */
  const waitFor = async (pred, timeoutMs = 10000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      if (pred(hits)) return true;
      await sleep(100);
    }
    return pred(hits);
  };
  return { server, port, url, hits, hitsFor, waitFor, close: () => new Promise((r) => server.close(r)) };
}

export function verifySignature(hit, secret) {
  const ts = hit.headers['x-gatehouse-timestamp'];
  const sig = hit.headers['x-gatehouse-signature'] || '';
  const expected = 'sha256=' + createHmac('sha256', secret).update(`${ts}.${hit.raw}`).digest('hex');
  return { ok: sig === expected, ts, sig, expected };
}

// ---------------------------------------------------------------------------------------------------------------
// Multipart and image builders
// ---------------------------------------------------------------------------------------------------------------
export function multipart(parts) {
  const boundary = `----redteam${rand(8)}`;
  const chunks = [];
  for (const p of parts) {
    let head = `--${boundary}\r\nContent-Disposition: form-data; name="${p.name}"`;
    if (p.filename !== undefined) head += `; filename="${p.filename}"`;
    head += '\r\n';
    if (p.filename !== undefined || p.contentType)
      head += `Content-Type: ${p.contentType ?? 'application/octet-stream'}\r\n`;
    head += '\r\n';
    chunks.push(Buffer.from(head, 'utf8'));
    chunks.push(typeof p.content === 'string' ? Buffer.from(p.content, 'utf8') : p.content);
    chunks.push(Buffer.from('\r\n', 'utf8'));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`, 'utf8'));
  return { raw: Buffer.concat(chunks), contentType: `multipart/form-data; boundary=${boundary}` };
}

export function fileUpload(content, filename = 'upload.bin', contentType = 'application/octet-stream') {
  return multipart([{ name: 'file', filename, contentType, content }]);
}

export async function upload(method, path, token, content, filename, contentType) {
  const m = fileUpload(content, filename, contentType);
  return req(method, path, { token, raw: m.raw, contentType: m.contentType, timeoutMs: 60000 });
}

export const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function pngChunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body) >>> 0);
  return Buffer.concat([length, body, crc]);
}

/** A valid 2×2 RGB PNG; with `size`, padded (in a tEXt chunk) to exactly that many bytes. */
export function validPng(tag = 'a', size) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(2, 0);
  ihdr.writeUInt32BE(2, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const pixels = Buffer.from([0, 255, 0, 0, 0, 255, 0, 0, 0, 0, 255, 255, 255, 255]);
  const head = Buffer.concat([PNG_SIGNATURE, pngChunk('IHDR', ihdr), pngChunk('IDAT', deflateSync(pixels))]);
  const iend = pngChunk('IEND', Buffer.alloc(0));
  let text = Buffer.from(`Comment\0${tag}`, 'latin1');
  if (size !== undefined) {
    const pad = size - (head.length + iend.length + 12 + text.length);
    if (pad < 0) throw new Error(`validPng: ${size} bytes is too small`);
    text = Buffer.concat([text, Buffer.alloc(pad, 0x78)]);
  }
  return Buffer.concat([head, pngChunk('tEXt', text), iend]);
}

/** A 2×2 baseline JPEG (written by macOS sips). */
const BASE_JPEG = Buffer.from(
  'ffd8ffe000104a46494600010100004800480000ffe1004c4578696600004d4d002a00000008000187690004000000010000001a000000000003a00100030000000100010000a00200040000000100000002a0030004000000010000000200000000ffed003850686f746f73686f7020332e30003842494d04040000000000003842494d0425000000000010d41d8cd98f00b204e9800998ecf8427effc00011080002000203012200021101031101ffc4001f0000010501010101010100000000000000000102030405060708090a0bffc400b5100002010303020403050504040000017d01020300041105122131410613516107227114328191a1082342b1c11552d1f02433627282090a161718191a25262728292a3435363738393a434445464748494a535455565758595a636465666768696a737475767778797a838485868788898a92939495969798999aa2a3a4a5a6a7a8a9aab2b3b4b5b6b7b8b9bac2c3c4c5c6c7c8c9cad2d3d4d5d6d7d8d9dae1e2e3e4e5e6e7e8e9eaf1f2f3f4f5f6f7f8f9faffc4001f0100030101010101010101010000000000000102030405060708090a0bffc400b51100020102040403040705040400010277000102031104052131061241510761711322328108144291a1b1c109233352f0156272d10a162434e125f11718191a262728292a35363738393a434445464748494a535455565758595a636465666768696a737475767778797a82838485868788898a92939495969798999aa2a3a4a5a6a7a8a9aab2b3b4b5b6b7b8b9bac2c3c4c5c6c7c8c9cad2d3d4d5d6d7d8d9dae2e3e4e5e6e7e8e9eaf2f3f4f5f6f7f8f9faffdb0043000606060606060a06060a0e0a0a0a0e120e0e0e0e12171212121212171c1717171717171c1c1c1c1c1c1c1c22222222222227272727272c2c2c2c2c2c2c2c2c2cffdb0043010707070b0a0b130a0a132e1f1a1f2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2effdd00040001ffda000c03010002110311003f00f75f07e97a64de12d1e69ad61777b0b666668d4924c4a49248e49ae8ff00b1f48ff9f383fefd2ff8565f82ff00e44ed13fec1f6bff00a296ba5a00ffd9',
  'hex',
);

export function validJpeg(tag = 'a') {
  const text = Buffer.from(tag, 'utf8');
  const com = Buffer.alloc(4);
  com.writeUInt16BE(0xfffe, 0);
  com.writeUInt16BE(text.length + 2, 2);
  return Buffer.concat([BASE_JPEG.subarray(0, 2), com, text, BASE_JPEG.subarray(2)]);
}

/** Minimal CSV: header + rows (arrays of cells, quoted when needed). */
export function csv(rows, header = ['email', 'name', 'ticket_type']) {
  const cell = (v) => {
    const s = String(v);
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [header, ...rows].map((r) => r.map(cell).join(',')).join('\r\n') + '\r\n';
}

/** Parse a CSV text into rows of cells (RFC 4180). */
export function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
        } else quoted = false;
      } else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') {
      row.push(cell);
      cell = '';
    } else if (c === '\r') {
      /* skip */
    } else if (c === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else cell += c;
  }
  if (cell.length || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

/** Tampered / forged JWT variants for a real token. */
export function forgedTokens(token) {
  const [h, p, s] = token.split('.');
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const payload = JSON.parse(Buffer.from(p, 'base64url').toString());
  return {
    garbage: 'not-a-token',
    emptyBearer: '',
    tamperedPayload: `${h}.${b64({ ...payload, sub: uuid() })}.${s}`,
    algNone: `${b64({ alg: 'none', typ: 'JWT' })}.${p}.`,
    algNoneNoSig: `${b64({ alg: 'none', typ: 'JWT' })}.${p}`,
    wrongSecret: `${h}.${p}.${createHmac('sha256', 'wrong-secret').update(`${h}.${p}`).digest('base64url')}`,
    expired: `${h}.${b64({ ...payload, exp: Math.floor(Date.now() / 1000) - 10 })}.${s}`,
    noSignature: `${h}.${p}.`,
    payload,
  };
}
