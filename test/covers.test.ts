// Slice 12 `covers`: cover image upload and public serving. Contract: docs/API.md
// "PUT /api/orgs/{orgId}/events/{eventId}/cover" and "GET /api/events/{eventId}/cover"; SPEC:310–315; D-039 (409 on
// cancelled events, drafts allowed), D-043 (bytea in `event_covers`, sniffed type, nosniff); CR-1.23 (teams).
import { randomUUID } from 'node:crypto';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pool } from '../src/db/pool.js';
import { authHeader, createTestApp } from './helpers/app.js';
import { createUser } from './helpers/auth.js';
import { resetDb } from './helpers/db.js';
import { PNG_SIGNATURE, validJpeg, validPng } from './helpers/images.js';
import { fileUpload, multipart } from './helpers/multipart.js';

const MAX_BYTES = 5_242_880;
const PNG_SIG = PNG_SIGNATURE;

/** A real PNG / JPEG whose bytes differ per call (the tag and a UUID go into a text chunk / comment segment). */
const png = (tag = 'a') => validPng(`${tag}-${randomUUID()}`);
const jpeg = (tag = 'a') => validJpeg(`${tag}-${randomUUID()}`);
/** A real PNG of exactly `size` bytes (padded text chunk). */
const paddedPng = (size: number) => validPng('padded', size);

type User = Awaited<ReturnType<typeof createUser>>;
type Org = { id: string; slug: string; base: string; owner: User };

let app: FastifyInstance;

beforeAll(async () => {
  await resetDb();
  app = await createTestApp({ config: { webhookWorkerEnabled: false, orderSweeperEnabled: false } });
  await app.ready();
});

afterAll(async () => {
  await app?.close();
  await pool.end();
});

const req = (method: 'GET' | 'POST' | 'PUT', url: string, token?: string, payload?: unknown) =>
  app.inject({
    method,
    url,
    headers: token ? authHeader(token) : {},
    ...(payload === undefined ? {} : { payload: payload as object }),
  });

/** PUT the cover with a prepared multipart body (or any `{payload, headers}` pair). */
const putCover = (
  org: Org | string,
  event: string,
  token: string | undefined,
  body: { payload: Buffer | string; headers: Record<string, string> },
) =>
  app.inject({
    method: 'PUT',
    url: `/api/orgs/${typeof org === 'string' ? org : org.id}/events/${event}/cover`,
    headers: { ...(token ? authHeader(token) : {}), ...body.headers },
    payload: body.payload,
  });

/** A non-multipart body. */
const JSON_BODY = { payload: '{}', headers: { 'content-type': 'application/json' } };

const getCover = (event: string) => app.inject({ method: 'GET', url: `/api/events/${event}/cover` });

function expectError(res: LightMyRequestResponse, status: number, code: string) {
  expect(res.statusCode, res.body).toBe(status);
  expect(res.headers['content-type']).toMatch(/^application\/json/);
  expect(res.json()).toEqual({ error: { code, message: expect.any(String) } });
}

function expectCoverOk(res: LightMyRequestResponse, event: string) {
  expect(res.statusCode, res.body).toBe(200);
  expect(res.headers['content-type']).toMatch(/^application\/json/);
  expect(res.json()).toEqual({ cover_url: `/api/events/${event}/cover` });
}

function expectServed(res: LightMyRequestResponse, bytes: Buffer, type: 'image/png' | 'image/jpeg') {
  expect(res.statusCode, res.body.slice(0, 200)).toBe(200);
  expect(res.headers['content-type']).toBe(type);
  expect(res.headers['x-content-type-options']).toBe('nosniff');
  expect(Buffer.compare(res.rawPayload, bytes)).toBe(0);
}

async function create(url: string, token: string, payload: object, key: string): Promise<string> {
  const res = await req('POST', url, token, payload);
  expect(res.statusCode, res.body).toBe(201);
  return res.json()[key].id as string;
}

let slugN = 0;
const uniqueSlug = () => `cov-${process.pid}-${Date.now().toString(36)}-${++slugN}`;

async function newOrg(): Promise<Org> {
  const owner = await createUser(app, { name: 'Owner' });
  const slug = uniqueSlug();
  const id = await create('/api/orgs', owner.token, { name: 'Covers org', slug }, 'org');
  return { id, slug, base: `/api/orgs/${id}`, owner };
}

async function addStaff(org: Org) {
  const staff = await createUser(app, { name: 'Staff' });
  const add = await req('POST', `${org.base}/members`, org.owner.token, { email: staff.user.email, role: 'staff' });
  expect(add.statusCode, add.body).toBe(201);
  return staff;
}

async function staffIn(org: Org, team: string, role: 'lead' | 'member') {
  const staff = await addStaff(org);
  const join = await req('POST', `${org.base}/teams/${team}/members`, org.owner.token, {
    user_id: staff.user.id,
    role,
  });
  expect(join.statusCode, join.body).toBe(201);
  return staff;
}

/** A draft event (2099) with no ticket types; `publishEvent` adds one and publishes. */
async function newDraft(org: Org, team?: string): Promise<string> {
  return create(
    `${org.base}/events`,
    org.owner.token,
    {
      title: 'Cover test event',
      timezone: 'UTC',
      starts_at_local: '2099-06-01T18:00',
      ends_at_local: '2099-06-01T23:00',
      ...(team ? { team_id: team } : {}),
    },
    'event',
  );
}

async function publishEvent(org: Org, event: string) {
  await create(
    `${org.base}/events/${event}/ticket-types`,
    org.owner.token,
    { name: 'General', price_cents: 2500, quantity: 100 },
    'ticket_type',
  );
  const res = await req('POST', `${org.base}/events/${event}/publish`, org.owner.token);
  expect(res.statusCode, res.body).toBe(200);
}

async function newPublished(org: Org, team?: string): Promise<string> {
  const event = await newDraft(org, team);
  await publishEvent(org, event);
  return event;
}

async function cancelEvent(org: Org, event: string) {
  const res = await req('POST', `${org.base}/events/${event}/cancel`, org.owner.token);
  expect(res.statusCode, res.body).toBe(200);
}

async function coverRows(event: string) {
  const { rows } = await pool.query<{ content_type: string; size: number; data: Buffer }>(
    'SELECT content_type, octet_length(data)::int AS size, data FROM event_covers WHERE event_id = $1',
    [event],
  );
  return rows;
}

describe('PUT /api/orgs/{orgId}/events/{eventId}/cover', () => {
  let org: Org;
  beforeAll(async () => {
    org = await newOrg();
  });

  it('owner uploads a PNG: 200 with exactly {cover_url}, served after publish with image/png and nosniff', async () => {
    const event = await newDraft(org);
    const bytes = png();
    expectCoverOk(await putCover(org, event, org.owner.token, fileUpload(bytes, 'cover.png', 'image/png')), event);
    await publishEvent(org, event);
    expectServed(await getCover(event), bytes, 'image/png');
  });

  it('a JPEG upload is served with image/jpeg', async () => {
    const event = await newPublished(org);
    const bytes = jpeg();
    expectCoverOk(await putCover(org, event, org.owner.token, fileUpload(bytes, 'cover.jpg', 'image/jpeg')), event);
    expectServed(await getCover(event), bytes, 'image/jpeg');
  });

  it('stores the cover in Postgres with the sniffed content type and exact size', async () => {
    const event = await newPublished(org);
    const bytes = jpeg('db');
    expectCoverOk(await putCover(org, event, org.owner.token, fileUpload(bytes, 'x.png', 'image/png')), event);
    const rows = await coverRows(event);
    expect(rows.map((r) => ({ content_type: r.content_type, size: r.size }))).toEqual([
      { content_type: 'image/jpeg', size: bytes.length },
    ]);
    expect(Buffer.compare(rows[0]!.data, bytes)).toBe(0);
  });

  describe('type detection from bytes only', () => {
    it('accepts PNG bytes named notes.txt with text/plain and serves them as image/png', async () => {
      const event = await newPublished(org);
      const bytes = png('txt');
      expectCoverOk(await putCover(org, event, org.owner.token, fileUpload(bytes, 'notes.txt', 'text/plain')), event);
      expectServed(await getCover(event), bytes, 'image/png');
    });

    it('accepts JPEG bytes named photo.gif with image/gif and serves them as image/jpeg', async () => {
      const event = await newPublished(org);
      const bytes = jpeg('gif-named');
      expectCoverOk(await putCover(org, event, org.owner.token, fileUpload(bytes, 'photo.gif', 'image/gif')), event);
      expectServed(await getCover(event), bytes, 'image/jpeg');
    });

    it.each([
      ['text bytes named photo.png with image/png', Buffer.from('just text'), 'photo.png', 'image/png'],
      ['a GIF', Buffer.from('GIF89a\x01\x00\x01\x00\x80\x00\x00', 'latin1'), 'cover.gif', 'image/gif'],
      ['plain text', Buffer.from('hello world\n'), 'notes.txt', 'text/plain'],
      ['an empty file', Buffer.alloc(0), 'empty.png', 'image/png'],
      ['a truncated PNG signature (first 4 bytes only)', PNG_SIG.subarray(0, 4), 'short.png', 'image/png'],
      ['a PNG signature missing its last byte', PNG_SIG.subarray(0, 7), 'short7.png', 'image/png'],
      ['JPEG magic preceded by a space', Buffer.concat([Buffer.from(' '), jpeg('space')]), 'space.jpg', 'image/jpeg'],
      ['PNG magic preceded by a space', Buffer.concat([Buffer.from(' '), png('space')]), 'space.png', 'image/png'],
      ['a JPEG with only the first two magic bytes', Buffer.from([0xff, 0xd8]), 'short.jpg', 'image/jpeg'],
    ])('rejects %s → 400 unsupported_media_type and stores nothing', async (_label, content, filename, type) => {
      const event = await newPublished(org);
      expectError(
        await putCover(org, event, org.owner.token, fileUpload(content, filename, type)),
        400,
        'unsupported_media_type',
      );
      expect(await coverRows(event)).toEqual([]);
      expectError(await getCover(event), 404, 'not_found');
    });

    it('a rejected upload leaves the previous cover in place', async () => {
      const event = await newPublished(org);
      const bytes = png('keep');
      expectCoverOk(await putCover(org, event, org.owner.token, fileUpload(bytes)), event);
      expectError(
        await putCover(org, event, org.owner.token, fileUpload('GIF89a-not-allowed', 'x.png', 'image/png')),
        400,
        'unsupported_media_type',
      );
      expectServed(await getCover(event), bytes, 'image/png');
    });
  });

  describe('size limit', () => {
    it('accepts a file of exactly 5,242,880 bytes', async () => {
      const event = await newPublished(org);
      const bytes = paddedPng(MAX_BYTES);
      expectCoverOk(await putCover(org, event, org.owner.token, fileUpload(bytes, 'big.png', 'image/png')), event);
      const rows = await coverRows(event);
      expect(rows.map((r) => ({ content_type: r.content_type, size: r.size }))).toEqual([
        { content_type: 'image/png', size: MAX_BYTES },
      ]);
      expectServed(await getCover(event), bytes, 'image/png');
    });

    it('rejects 5,242,881 bytes with 413 payload_too_large and keeps the previous cover', async () => {
      const event = await newPublished(org);
      const previous = jpeg('prev');
      expectCoverOk(await putCover(org, event, org.owner.token, fileUpload(previous)), event);
      expectError(
        await putCover(org, event, org.owner.token, fileUpload(paddedPng(MAX_BYTES + 1), 'big.png', 'image/png')),
        413,
        'payload_too_large',
      );
      const rows = await coverRows(event);
      expect(rows.map((r) => ({ content_type: r.content_type, size: r.size }))).toEqual([
        { content_type: 'image/jpeg', size: previous.length },
      ]);
      expectServed(await getCover(event), previous, 'image/jpeg');
    });

    it('rejects an oversized file with no previous cover and stores nothing', async () => {
      const event = await newPublished(org);
      expectError(
        await putCover(org, event, org.owner.token, fileUpload(paddedPng(MAX_BYTES + 1))),
        413,
        'payload_too_large',
      );
      expect(await coverRows(event)).toEqual([]);
    });

    it('413 comes before 400: an oversized non-image file → 413', async () => {
      const event = await newPublished(org);
      const big = Buffer.alloc(MAX_BYTES + 1, 0x41); // "AAAA…": not PNG or JPEG
      expectError(
        await putCover(org, event, org.owner.token, fileUpload(big, 'big.txt', 'text/plain')),
        413,
        'payload_too_large',
      );
    });
  });

  describe('replace', () => {
    it('a new upload replaces the old one: GET serves the new bytes and type, one row in event_covers', async () => {
      const event = await newPublished(org);
      const first = png('first');
      const second = jpeg('second');
      expectCoverOk(await putCover(org, event, org.owner.token, fileUpload(first)), event);
      expectServed(await getCover(event), first, 'image/png');
      expectCoverOk(await putCover(org, event, org.owner.token, fileUpload(second)), event);
      expectServed(await getCover(event), second, 'image/jpeg');
      const rows = await coverRows(event);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.content_type).toBe('image/jpeg');
      expect(Buffer.compare(rows[0]!.data, second)).toBe(0);
    });

    it('parallel uploads to the same event all succeed and leave exactly one row holding one of them', async () => {
      const event = await newPublished(org);
      const uploads = Array.from({ length: 10 }, (_, i) => (i % 2 ? png(`p${i}`) : jpeg(`j${i}`)));
      const results = await Promise.all(uploads.map((b) => putCover(org, event, org.owner.token, fileUpload(b))));
      results.forEach((r) => expectCoverOk(r, event));
      const rows = await coverRows(event);
      expect(rows).toHaveLength(1);
      expect(uploads.some((b) => Buffer.compare(b, rows[0]!.data) === 0)).toBe(true);
    });
  });

  describe('event status', () => {
    it('a draft event accepts an upload (200)', async () => {
      const event = await newDraft(org);
      expectCoverOk(await putCover(org, event, org.owner.token, fileUpload(png('draft'))), event);
      expect(await coverRows(event)).toHaveLength(1);
    });

    it('a cancelled event → 409 event_cancelled and the cover is unchanged', async () => {
      const event = await newPublished(org);
      const bytes = png('before-cancel');
      expectCoverOk(await putCover(org, event, org.owner.token, fileUpload(bytes)), event);
      await cancelEvent(org, event);
      expectError(await putCover(org, event, org.owner.token, fileUpload(jpeg('after'))), 409, 'event_cancelled');
      const rows = await coverRows(event);
      expect(rows).toHaveLength(1);
      expect(Buffer.compare(rows[0]!.data, bytes)).toBe(0);
    });

    it('a cancelled draft → 409 event_cancelled', async () => {
      const event = await newDraft(org);
      await cancelEvent(org, event);
      expectError(await putCover(org, event, org.owner.token, fileUpload(png())), 409, 'event_cancelled');
      expect(await coverRows(event)).toEqual([]);
    });

    it('on a cancelled event 413 and 400 come before 409', async () => {
      const event = await newPublished(org);
      await cancelEvent(org, event);
      expectError(
        await putCover(org, event, org.owner.token, fileUpload(paddedPng(MAX_BYTES + 1))),
        413,
        'payload_too_large',
      );
      expectError(
        await putCover(org, event, org.owner.token, fileUpload('GIF89a', 'x.gif', 'image/gif')),
        400,
        'unsupported_media_type',
      );
      expectError(
        await putCover(org, event, org.owner.token, JSON_BODY),
        400,
        'validation_error',
      );
    });
  });

  describe('malformed requests', () => {
    it('a JSON body (not multipart) → 400 validation_error', async () => {
      const event = await newPublished(org);
      const res = await putCover(org, event, org.owner.token, {
        payload: JSON.stringify({ file: PNG_SIG.toString('base64') }),
        headers: { 'content-type': 'application/json' },
      });
      expectError(res, 400, 'validation_error');
      expect(await coverRows(event)).toEqual([]);
    });

    it('a multipart body with only a text field and no file part → 400 validation_error', async () => {
      const event = await newPublished(org);
      expectError(
        await putCover(org, event, org.owner.token, multipart([{ name: 'note', content: 'no file here' }])),
        400,
        'validation_error',
      );
      expect(await coverRows(event)).toEqual([]);
    });

    it('a multipart body whose file is under another field name → 400 validation_error', async () => {
      const event = await newPublished(org);
      expectError(
        await putCover(
          org,
          event,
          org.owner.token,
          multipart([{ name: 'image', filename: 'cover.png', contentType: 'image/png', content: png() }]),
        ),
        400,
        'validation_error',
      );
      expect(await coverRows(event)).toEqual([]);
    });

    it('an empty request with no body → 400 validation_error', async () => {
      const event = await newPublished(org);
      const res = await app.inject({
        method: 'PUT',
        url: `${org.base}/events/${event}/cover`,
        headers: authHeader(org.owner.token),
      });
      expectError(res, 400, 'validation_error');
    });
  });

  describe('auth and ownership', () => {
    it('no token or a bad token → 401 unauthenticated, before any 404, 413 or 400', async () => {
      const event = await newPublished(org);
      expectError(await putCover(org, event, undefined, fileUpload(png())), 401, 'unauthenticated');
      expectError(await putCover(org, event, 'not-a-jwt', fileUpload(png())), 401, 'unauthenticated');
      expectError(await putCover(randomUUID(), randomUUID(), undefined, fileUpload(png())), 401, 'unauthenticated');
      expectError(await putCover(org, 'not-a-uuid', undefined, fileUpload(png())), 401, 'unauthenticated');
      expectError(
        await putCover(org, event, undefined, fileUpload(paddedPng(MAX_BYTES + 1))),
        401,
        'unauthenticated',
      );
      expectError(
        await putCover(org, event, undefined, JSON_BODY),
        401,
        'unauthenticated',
      );
      expect(await coverRows(event)).toEqual([]);
    });

    it('a non-member → 404 not_found, even with an oversized or non-multipart body', async () => {
      const event = await newPublished(org);
      const stranger = await createUser(app);
      expectError(await putCover(org, event, stranger.token, fileUpload(png())), 404, 'not_found');
      expectError(await putCover(org, event, stranger.token, fileUpload(paddedPng(MAX_BYTES + 1))), 404, 'not_found');
      expectError(
        await putCover(org, event, stranger.token, JSON_BODY),
        404,
        'not_found',
      );
      expect(await coverRows(event)).toEqual([]);
    });

    it('an unknown org, unknown or malformed event id, or another org’s event → 404 not_found', async () => {
      const other = await newOrg();
      const otherEvent = await newPublished(other);
      expectError(await putCover(randomUUID(), otherEvent, org.owner.token, fileUpload(png())), 404, 'not_found');
      expectError(await putCover('not-a-uuid', otherEvent, org.owner.token, fileUpload(png())), 404, 'not_found');
      expectError(await putCover(org, randomUUID(), org.owner.token, fileUpload(png())), 404, 'not_found');
      expectError(await putCover(org, 'not-a-uuid', org.owner.token, fileUpload(png())), 404, 'not_found');
      expectError(await putCover(org, otherEvent, org.owner.token, fileUpload(png())), 404, 'not_found');
      expectError(await putCover(other, otherEvent, org.owner.token, fileUpload(png())), 404, 'not_found');
      expectError(
        await putCover(org, otherEvent, org.owner.token, fileUpload(paddedPng(MAX_BYTES + 1))),
        404,
        'not_found',
      );
      expect(await coverRows(otherEvent)).toEqual([]);
    });

    it('staff (in no team) can upload: 200', async () => {
      const event = await newPublished(org);
      const staff = await addStaff(org);
      const bytes = jpeg('staff');
      expectCoverOk(await putCover(org, event, staff.token, fileUpload(bytes)), event);
      expectServed(await getCover(event), bytes, 'image/jpeg');
    });

    it('[CR-1.23] non-covering team staff → 404 before 413/400; covering staff → 200; public GET unaffected', async () => {
      const music = await create(`${org.base}/teams`, org.owner.token, { name: `Music ${randomUUID()}` }, 'team');
      const sports = await create(`${org.base}/teams`, org.owner.token, { name: `Sports ${randomUUID()}` }, 'team');
      const sportsMember = await staffIn(org, sports, 'member');
      const sportsLead = await staffIn(org, sports, 'lead');
      const musicMember = await staffIn(org, music, 'member');
      const musicLead = await staffIn(org, music, 'lead');
      const event = await newPublished(org, music);

      for (const outsider of [sportsMember, sportsLead]) {
        expectError(await putCover(org, event, outsider.token, fileUpload(png())), 404, 'not_found');
        expectError(
          await putCover(org, event, outsider.token, fileUpload(paddedPng(MAX_BYTES + 1))),
          404,
          'not_found',
        );
        expectError(
          await putCover(org, event, outsider.token, JSON_BODY),
          404,
          'not_found',
        );
        expectError(
          await putCover(org, event, outsider.token, fileUpload('GIF89a', 'x.gif', 'image/gif')),
          404,
          'not_found',
        );
      }
      expect(await coverRows(event)).toEqual([]);

      const fromMember = png('music-member');
      expectCoverOk(await putCover(org, event, musicMember.token, fileUpload(fromMember)), event);
      const fromLead = jpeg('music-lead');
      expectCoverOk(await putCover(org, event, musicLead.token, fileUpload(fromLead)), event);

      // The public GET needs no auth and ignores teams.
      expectServed(await getCover(event), fromLead, 'image/jpeg');

      // An event with no team is covered by every member (docs/API.md "Words"), so the outsider can upload there.
      const noTeam = await newPublished(org);
      expectCoverOk(await putCover(org, noTeam, sportsMember.token, fileUpload(png('no-team'))), noTeam);

      // 404 for the outsider still wins on a cancelled event (not 409).
      await cancelEvent(org, event);
      expectError(await putCover(org, event, sportsMember.token, fileUpload(png())), 404, 'not_found');
      expectError(await putCover(org, event, musicMember.token, fileUpload(png())), 409, 'event_cancelled');
    });
  });
});

describe('GET /api/events/{eventId}/cover', () => {
  let org: Org;
  beforeAll(async () => {
    org = await newOrg();
  });

  it('serves a published event’s cover without auth: exact bytes, image/png, nosniff', async () => {
    const event = await newPublished(org);
    const bytes = png('public');
    expectCoverOk(await putCover(org, event, org.owner.token, fileUpload(bytes)), event);
    expectServed(await getCover(event), bytes, 'image/png');
  });

  it('a draft event with a cover → 404 not_found; served once published', async () => {
    const event = await newDraft(org);
    const bytes = jpeg('draft');
    expectCoverOk(await putCover(org, event, org.owner.token, fileUpload(bytes)), event);
    expectError(await getCover(event), 404, 'not_found');
    await publishEvent(org, event);
    expectServed(await getCover(event), bytes, 'image/jpeg');
  });

  it('a cancelled event that had a cover → 404 not_found', async () => {
    const event = await newPublished(org);
    expectCoverOk(await putCover(org, event, org.owner.token, fileUpload(png('cancel'))), event);
    await cancelEvent(org, event);
    expectError(await getCover(event), 404, 'not_found');
  });

  it('a published event without a cover → 404 not_found', async () => {
    const event = await newPublished(org);
    expectError(await getCover(event), 404, 'not_found');
  });

  it('an unknown UUID or a malformed id → 404 not_found', async () => {
    expectError(await getCover(randomUUID()), 404, 'not_found');
    expectError(await getCover('not-a-uuid'), 404, 'not_found');
  });
});

describe('cover_url on event objects', () => {
  let org: Org;
  beforeAll(async () => {
    org = await newOrg();
  });

  async function coverUrls(event: string) {
    const orgGet = await req('GET', `${org.base}/events/${event}`, org.owner.token);
    expect(orgGet.statusCode, orgGet.body).toBe(200);
    const orgList = await req('GET', `${org.base}/events?limit=100`, org.owner.token);
    expect(orgList.statusCode, orgList.body).toBe(200);
    const pubGet = await req('GET', `/api/events/${event}`);
    expect(pubGet.statusCode, pubGet.body).toBe(200);
    const pubList = await req('GET', `/api/events?org=${org.slug}&limit=100`);
    expect(pubList.statusCode, pubList.body).toBe(200);
    const find = (items: { id: string; cover_url: unknown }[]) => {
      const found = items.find((e) => e.id === event);
      expect(found).toBeDefined();
      return found!.cover_url;
    };
    return {
      orgGet: orgGet.json().event.cover_url,
      orgList: find(orgList.json().items),
      pubGet: pubGet.json().event.cover_url,
      pubList: find(pubList.json().items),
    };
  }

  it('is null before any upload and "/api/events/<id>/cover" after, on org and public GET and lists', async () => {
    const event = await newPublished(org);
    const sibling = await newPublished(org);
    const nulls = { orgGet: null, orgList: null, pubGet: null, pubList: null };
    expect(await coverUrls(event)).toEqual(nulls);

    expectCoverOk(await putCover(org, event, org.owner.token, fileUpload(png('url'))), event);
    const url = `/api/events/${event}/cover`;
    expect(await coverUrls(event)).toEqual({ orgGet: url, orgList: url, pubGet: url, pubList: url });

    // Another event in the same org is untouched.
    expect(await coverUrls(sibling)).toEqual(nulls);
  });

  it('is set on a draft event’s org view after upload', async () => {
    const event = await newDraft(org);
    const before = await req('GET', `${org.base}/events/${event}`, org.owner.token);
    expect(before.json().event.cover_url).toBeNull();
    expectCoverOk(await putCover(org, event, org.owner.token, fileUpload(jpeg('draft-url'))), event);
    const after = await req('GET', `${org.base}/events/${event}`, org.owner.token);
    expect(after.json().event.cover_url).toBe(`/api/events/${event}/cover`);
  });

  it('stays the same URL after a replace', async () => {
    const event = await newPublished(org);
    expectCoverOk(await putCover(org, event, org.owner.token, fileUpload(png('r1'))), event);
    expectCoverOk(await putCover(org, event, org.owner.token, fileUpload(jpeg('r2'))), event);
    const url = `/api/events/${event}/cover`;
    expect(await coverUrls(event)).toEqual({ orgGet: url, orgList: url, pubGet: url, pubList: url });
  });
});
