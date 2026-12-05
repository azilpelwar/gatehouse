// Upload routes over a real socket (D-080, D-081, D-082): what app.inject() can't show.
// - The whole multipart body is validated before anything is written: a second file → 413, a part that never
//   finishes → 400, on both upload routes, with no tickets issued and the existing cover unchanged.
// - A sender that trickles a file in is cut off after uploadTimeoutMs.
// - CSV records with bad quoting but an unambiguous end are reported as row errors; the rest import.
// - Covers must be complete PNG/JPEG files; a rejected upload leaves the previous cover served.
import { connect } from 'node:net';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pool } from '../src/db/pool.js';
import { authHeader, createTestApp } from './helpers/app.js';
import { createUser } from './helpers/auth.js';
import { resetDb } from './helpers/db.js';
import { PNG_SIGNATURE, validJpeg, validPng } from './helpers/images.js';
import { fileUpload, multipart } from './helpers/multipart.js';

const UPLOAD_TIMEOUT_MS = 300;

let app: FastifyInstance;
let base: string;
let token: string;

beforeAll(async () => {
  await resetDb();
  app = await createTestApp({
    config: { webhookWorkerEnabled: false, orderSweeperEnabled: false, uploadTimeoutMs: UPLOAD_TIMEOUT_MS },
  });
  await app.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  token = (await createUser(app, { name: 'Owner' })).token;
});

afterAll(async () => {
  await app?.close();
  await pool.end();
});

let slugN = 0;

/** A published event with one ticket type "General" of 10; returns the org and event ids. */
async function newEvent(): Promise<{ orgId: string; eventId: string }> {
  const call = async (url: string, payload?: object) => {
    const res = await app.inject({ method: 'POST', url, headers: authHeader(token), payload });
    expect(res.statusCode, res.body).toBeLessThan(300);
    return res.json();
  };
  const orgId = (await call('/api/orgs', { name: 'Upload org', slug: `up-${process.pid}-${Date.now()}-${++slugN}` }))
    .org.id as string;
  const eventId = (
    await call(`/api/orgs/${orgId}/events`, {
      title: 'Upload event',
      timezone: 'UTC',
      starts_at_local: '2099-06-01T18:00',
      ends_at_local: '2099-06-01T23:00',
    })
  ).event.id as string;
  await call(`/api/orgs/${orgId}/events/${eventId}/ticket-types`, { name: 'General', price_cents: 0, quantity: 10 });
  await call(`/api/orgs/${orgId}/events/${eventId}/publish`);
  return { orgId, eventId };
}

/** Sends a raw body over HTTP (fetch sets Content-Length from it). */
const send = (method: 'PUT' | 'POST', path: string, body: { payload: Buffer; headers: Record<string, string> }) =>
  fetch(`${base}${path}`, {
    method,
    headers: { ...authHeader(token), ...body.headers },
    body: body.payload,
    signal: AbortSignal.timeout(5_000),
  });

async function expectHttpError(res: Response, status: number, code: string) {
  expect(res.status).toBe(status);
  expect(await res.json()).toEqual({ error: { code, message: expect.any(String) } });
}

const coverPath = (e: { orgId: string; eventId: string }) => `/api/orgs/${e.orgId}/events/${e.eventId}/cover`;
const importPath = (e: { orgId: string; eventId: string }) =>
  `/api/orgs/${e.orgId}/events/${e.eventId}/attendees/import`;

async function expectCoverServed(eventId: string, bytes: Buffer, type: string) {
  const res = await fetch(`${base}/api/events/${eventId}/cover`);
  expect(res.status).toBe(200);
  expect(res.headers.get('content-type')).toBe(type);
  expect(Buffer.compare(Buffer.from(await res.arrayBuffer()), bytes)).toBe(0);
}

async function ticketCount(eventId: string): Promise<number> {
  const { rows } = await pool.query<{ n: number }>('SELECT count(*)::int AS n FROM tickets WHERE event_id = $1', [
    eventId,
  ]);
  return rows[0]!.n;
}

async function remaining(e: { orgId: string; eventId: string }): Promise<number> {
  const res = await app.inject({
    method: 'GET',
    url: `/api/orgs/${e.orgId}/events/${e.eventId}`,
    headers: authHeader(token),
  });
  return res.json().ticket_types[0].remaining as number;
}

/** The body cut short: the last part has started but the body ends before it (and the closing boundary) finish. */
function unfinished(body: { payload: Buffer; headers: Record<string, string> }, cut: number) {
  return { payload: body.payload.subarray(0, body.payload.length - cut), headers: body.headers };
}

const CSV = 'email,name,ticket_type\nada@example.com,Ada,General\n';

describe('the whole multipart body is validated before anything is written', () => {
  it('cover: a valid file followed by a second file → 413, and the previous cover stays', async () => {
    const e = await newEvent();
    const previous = validPng('previous');
    expect((await send('PUT', coverPath(e), fileUpload(previous, 'a.png', 'image/png'))).status).toBe(200);

    const body = multipart([
      { name: 'file', filename: 'new.png', contentType: 'image/png', content: validPng('new') },
      { name: 'file2', filename: 'extra.png', contentType: 'image/png', content: validPng('extra') },
    ]);
    await expectHttpError(await send('PUT', coverPath(e), body), 413, 'payload_too_large');
    await expectCoverServed(e.eventId, previous, 'image/png');
  });

  it('cover: a valid file followed by an unfinished part → 400, and the previous cover stays', async () => {
    const e = await newEvent();
    const previous = validJpeg('previous');
    expect((await send('PUT', coverPath(e), fileUpload(previous, 'a.jpg', 'image/jpeg'))).status).toBe(200);

    const body = multipart([
      { name: 'file', filename: 'new.png', contentType: 'image/png', content: validPng('new') },
      { name: 'note', content: 'a text field that never finishes' },
    ]);
    // Cut inside the note's value: its part and the closing boundary never arrive.
    await expectHttpError(await send('PUT', coverPath(e), unfinished(body, 30)), 400, 'validation_error');
    await expectCoverServed(e.eventId, previous, 'image/jpeg');
  });

  it('cover: the file itself unfinished (no closing boundary) → 400, and no cover is stored', async () => {
    const e = await newEvent();
    const body = fileUpload(validPng('cut'), 'a.png', 'image/png');
    await expectHttpError(await send('PUT', coverPath(e), unfinished(body, 4)), 400, 'validation_error');
    expect((await fetch(`${base}/api/events/${e.eventId}/cover`)).status).toBe(404);
  });

  it('import: a valid CSV followed by a second file → 413, and no tickets are issued', async () => {
    const e = await newEvent();
    const body = multipart([
      { name: 'file', filename: 'guests.csv', contentType: 'text/csv', content: CSV },
      { name: 'more', filename: 'more.csv', contentType: 'text/csv', content: CSV },
    ]);
    await expectHttpError(await send('POST', importPath(e), body), 413, 'payload_too_large');
    expect(await ticketCount(e.eventId)).toBe(0);
    expect(await remaining(e)).toBe(10);
  });

  it('import: a valid CSV followed by an unfinished part → 400, and no tickets are issued', async () => {
    const e = await newEvent();
    const body = multipart([
      { name: 'file', filename: 'guests.csv', contentType: 'text/csv', content: CSV },
      { name: 'note', content: 'a text field that never finishes' },
    ]);
    await expectHttpError(await send('POST', importPath(e), unfinished(body, 30)), 400, 'validation_error');
    expect(await ticketCount(e.eventId)).toBe(0);
    expect(await remaining(e)).toBe(10);
  });

  it('a body over the parts limit → 413, and the connection still serves the next request', async () => {
    const e = await newEvent();
    const fields = Array.from({ length: 12 }, (_, i) => ({ name: `f${i}`, content: 'x' }));
    const body = multipart([
      ...fields,
      { name: 'file', filename: 'a.png', contentType: 'image/png', content: Buffer.alloc(3_000_000, 1) },
    ]);
    await expectHttpError(await send('PUT', coverPath(e), body), 413, 'payload_too_large');
    expect((await send('PUT', coverPath(e), fileUpload(validPng('ok'), 'a.png', 'image/png'))).status).toBe(200);
  });
});

describe('slow uploads', () => {
  it('closes the connection of an upload whose file stops arriving, after uploadTimeoutMs', async () => {
    const e = await newEvent();
    const boundary = '----stall';
    const socket = connect(Number(new URL(base).port), '127.0.0.1');
    const started = Date.now();
    const closed = new Promise<number>((resolve) => socket.on('close', () => resolve(Date.now() - started)));
    socket.on('error', () => {});
    socket.write(
      `PUT ${coverPath(e)} HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer ${token}\r\n` +
        `Content-Type: multipart/form-data; boundary=${boundary}\r\nContent-Length: 4000000\r\n\r\n`,
    );
    socket.write(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.png"\r\n` +
        'Content-Type: image/png\r\n\r\n',
    );
    socket.write(PNG_SIGNATURE); // ... and then nothing more
    const elapsed = await Promise.race([closed, new Promise<number>((r) => setTimeout(() => r(-1), 5_000))]);
    socket.destroy();
    expect(elapsed).toBeGreaterThanOrEqual(UPLOAD_TIMEOUT_MS - 50);
    expect(elapsed).toBeLessThan(3_000);
  });
});

describe('CSV import recovers from a malformed record with an unambiguous end', () => {
  it('imports the valid rows before and after it and reports it as row 2', async () => {
    const e = await newEvent();
    const csv =
      'email,name,ticket_type\r\n' +
      'ada@example.com,Ada,General\r\n' +
      '"bob@example.com"oops,Bob,General\r\n' + // text after a closing quote; the line end is plainly its end
      'grace@example.com,Grace,General\r\n';
    const res = await send('POST', importPath(e), fileUpload(csv, 'guests.csv', 'text/csv'));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ imported: 2, errors: [{ row: 2, reason: 'malformed row' }] });

    const { rows } = await pool.query<{ holder_email: string; order_id: string | null; price_cents: number }>(
      'SELECT holder_email, order_id, price_cents::int AS price_cents FROM tickets WHERE event_id = $1 ORDER BY holder_email',
      [e.eventId],
    );
    expect(rows).toEqual([
      { holder_email: 'ada@example.com', order_id: null, price_cents: 0 },
      { holder_email: 'grace@example.com', order_id: null, price_cents: 0 },
    ]);
    expect(await remaining(e)).toBe(8);
  });

  it('rejects the whole file with 400 when a quote after the bad text makes the record end ambiguous', async () => {
    const e = await newEvent();
    const csv = 'email,name,ticket_type\nada@example.com,Ada,General\n"bob@example.com"oops,"Bob\nx@y.z,Z,General\n';
    await expectHttpError(
      await send('POST', importPath(e), fileUpload(csv, 'g.csv', 'text/csv')),
      400,
      'validation_error',
    );
    expect(await ticketCount(e.eventId)).toBe(0);
  });

  it('rejects the whole file with 400 when the header row is malformed', async () => {
    const e = await newEvent();
    const csv = '"email"x,name,ticket_type\nada@example.com,Ada,General\n';
    await expectHttpError(
      await send('POST', importPath(e), fileUpload(csv, 'g.csv', 'text/csv')),
      400,
      'validation_error',
    );
    expect(await ticketCount(e.eventId)).toBe(0);
  });
});

describe('cover structure is checked from the bytes', () => {
  const png = validPng('full');
  const jpeg = validJpeg('full');
  const cases: [string, Buffer][] = [
    ['a signature-only PNG', PNG_SIGNATURE],
    ['a truncated PNG (IEND cut off)', png.subarray(0, png.length - 6)],
    ['a truncated PNG (inside IDAT)', png.subarray(0, 50)],
    ['a signature-only JPEG', Buffer.from([0xff, 0xd8, 0xff])],
    ['a truncated JPEG (EOI cut off)', jpeg.subarray(0, jpeg.length - 2)],
    ['a truncated JPEG (inside the scan)', jpeg.subarray(0, jpeg.length - 20)],
    ['a truncated JPEG (inside the headers)', jpeg.subarray(0, 300)],
  ];

  it.each(cases)('%s → 400 unsupported_media_type and the previous cover still serves', async (_name, bytes) => {
    const e = await newEvent();
    const previous = validJpeg('previous');
    expect((await send('PUT', coverPath(e), fileUpload(previous, 'p.jpg', 'image/jpeg'))).status).toBe(200);
    await expectHttpError(
      await send('PUT', coverPath(e), fileUpload(bytes, 'cover.png', 'image/png')),
      400,
      'unsupported_media_type',
    );
    await expectCoverServed(e.eventId, previous, 'image/jpeg');
  });

  it('serves complete PNG and JPEG uploads with their own type, and with CORP cross-origin', async () => {
    const e = await newEvent();
    expect((await send('PUT', coverPath(e), fileUpload(png, 'x.bin', 'application/octet-stream'))).status).toBe(200);
    await expectCoverServed(e.eventId, png, 'image/png');
    expect((await send('PUT', coverPath(e), fileUpload(jpeg, 'x.png', 'image/png'))).status).toBe(200);
    await expectCoverServed(e.eventId, jpeg, 'image/jpeg');

    const res = await fetch(`${base}/api/events/${e.eventId}/cover`);
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('cross-origin-resource-policy')).toBe('cross-origin');
  });
});
