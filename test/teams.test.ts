// CR-1 Teams (docs/CHANGE-REQUESTS.md, Addendum A). Contract: docs/API.md "Teams".
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pool, transactionRetryCount, withTransaction } from '../src/db/pool.js';
import { emit } from '../src/modules/webhooks/service.js';
import { authHeader, createTestApp } from './helpers/app.js';
import { createUser } from './helpers/auth.js';
import { resetDb } from './helpers/db.js';

let app: FastifyInstance;
const HOOK_HOST = 'hooks.example.test';

beforeAll(async () => {
  await resetDb();
  // Worker off: lead-webhook tests read the fan-out rows that emit() writes, no HTTP needed.
  app = await createTestApp({ config: { webhookAllowedHosts: [HOOK_HOST], webhookWorkerEnabled: false } });
  await app.ready();
});

afterAll(async () => {
  await app.close();
  await pool.end();
});

const ISO_Z = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const UNKNOWN_ID = '00000000-0000-4000-8000-000000000000';

type Token = string;
type Team = { id: string; org_id: string; name: string; parent_team_id: string | null; created_at: string };
type Event = Record<string, unknown> & { id: string; team_id: string | null; title: string };

const req = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, token?: Token, payload?: unknown) =>
  app.inject({
    method,
    url,
    headers: token ? authHeader(token) : {},
    ...(payload === undefined ? {} : { payload: payload as object }),
  });

function expectError(res: LightMyRequestResponse, status: number, code: string) {
  expect(res.statusCode, res.body).toBe(status);
  const body = res.json();
  expect(Object.keys(body)).toEqual(['error']);
  expect(Object.keys(body.error).sort()).toEqual(['code', 'message']);
  expect(body.error.code).toBe(code);
}

let slugN = 0;
const uniqueSlug = () => `tm-${process.pid}-${Date.now().toString(36)}-${++slugN}`;

type Person = { id: string; email: string; token: Token };

async function person(name = 'User'): Promise<Person> {
  const u = await createUser(app, { name });
  return { id: u.user.id, email: u.user.email, token: u.token };
}

/** An org with an owner; `staff(n)` adds org staff. */
async function newOrg() {
  const owner = await person('Owner');
  const res = await req('POST', '/api/orgs', owner.token, { name: 'Acme', slug: uniqueSlug() });
  expect(res.statusCode, res.body).toBe(201);
  const orgId = res.json().org.id as string;
  const base = `/api/orgs/${orgId}`;
  return {
    orgId,
    base,
    owner,
    async staff(name = 'Staff'): Promise<Person> {
      const p = await person(name);
      const add = await req('POST', `${base}/members`, owner.token, { email: p.email, role: 'staff' });
      expect(add.statusCode, add.body).toBe(201);
      return p;
    },
  };
}
type Org = Awaited<ReturnType<typeof newOrg>>;

const createTeam = (org: Org, token: Token, payload: unknown) => req('POST', `${org.base}/teams`, token, payload);

async function team(org: Org, name: string, parent: Team | null = null, token = org.owner.token): Promise<Team> {
  const res = await createTeam(org, token, { name, parent_team_id: parent?.id ?? null });
  expect(res.statusCode, res.body).toBe(201);
  return res.json().team as Team;
}

const addToTeam = (org: Org, t: Team, token: Token, userId: string, role: 'lead' | 'member') =>
  req('POST', `${org.base}/teams/${t.id}/members`, token, { user_id: userId, role });

async function join(org: Org, t: Team, p: Person, role: 'lead' | 'member' = 'member') {
  const res = await addToTeam(org, t, org.owner.token, p.id, role);
  expect(res.statusCode, res.body).toBe(201);
}

const removeFromTeam = (org: Org, t: Team, token: Token, userId: string) =>
  req('DELETE', `${org.base}/teams/${t.id}/members/${userId}`, token);

const EVENT_BODY = {
  title: 'Gig',
  timezone: 'America/Toronto',
  starts_at_local: '2027-06-01T19:00',
  ends_at_local: '2027-06-01T22:00',
};

async function event(org: Org, team: Team | null, token = org.owner.token, title = 'Gig'): Promise<Event> {
  const res = await req('POST', `${org.base}/events`, token, { ...EVENT_BODY, title, team_id: team?.id ?? null });
  expect(res.statusCode, res.body).toBe(201);
  return res.json().event as Event;
}

async function listEventIds(org: Org, token: Token): Promise<string[]> {
  const ids: string[] = [];
  let cursor: string | null = null;
  for (let i = 0; i < 50; i++) {
    const q: string = cursor ? `&cursor=${encodeURIComponent(cursor)}` : '';
    const res = await req('GET', `${org.base}/events?limit=2${q}`, token);
    expect(res.statusCode, res.body).toBe(200);
    const page = res.json() as { items: Event[]; next_cursor: string | null };
    ids.push(...page.items.map((e) => e.id));
    cursor = page.next_cursor;
    if (!cursor) return ids.sort();
  }
  throw new Error('too many pages');
}

/** Toronto > (Music, Sports); one event in each, plus one with no team. */
async function toronto() {
  const org = await newOrg();
  const tor = await team(org, 'Toronto');
  const music = await team(org, 'Music', tor);
  const sports = await team(org, 'Sports', tor);
  const ev = {
    none: await event(org, null, org.owner.token, 'No team'),
    tor: await event(org, tor, org.owner.token, 'Toronto'),
    music: await event(org, music, org.owner.token, 'Music'),
    sports: await event(org, sports, org.owner.token, 'Sports'),
  };
  return { org, tor, music, sports, ev };
}

const sorted = (...ids: string[]) => [...ids].sort();

// ---------------------------------------------------------------------------------------------------------------------

describe('POST /api/orgs/{orgId}/teams', () => {
  it('owner creates a root team → 201 {team} with exact keys', async () => {
    const org = await newOrg();
    const res = await createTeam(org, org.owner.token, { name: '  Toronto  ' });
    expect(res.statusCode, res.body).toBe(201);
    expect(Object.keys(res.json())).toEqual(['team']);
    const t = res.json().team as Team;
    expect(Object.keys(t).sort()).toEqual(['created_at', 'id', 'name', 'org_id', 'parent_team_id']);
    expect(t).toMatchObject({ name: 'Toronto', org_id: org.orgId, parent_team_id: null });
    expect(t.id).toMatch(UUID);
    expect(t.created_at).toMatch(ISO_Z);
  });

  it('owner creates a child team', async () => {
    const org = await newOrg();
    const root = await team(org, 'Toronto');
    const child = await team(org, 'Music', root);
    expect(child.parent_team_id).toBe(root.id);
  });

  it('401 without a token, 404 for a non-member', async () => {
    const org = await newOrg();
    expectError(await req('POST', `${org.base}/teams`, undefined, { name: 'X' }), 401, 'unauthenticated');
    const outsider = await person();
    expectError(await createTeam(org, outsider.token, { name: 'X' }), 404, 'not_found');
  });

  it('staff who leads nothing → 403, even with an invalid body (403 before 400)', async () => {
    const org = await newOrg();
    const staff = await org.staff();
    expectError(await createTeam(org, staff.token, { name: 'X' }), 403, 'forbidden');
    expectError(await createTeam(org, staff.token, { bogus: 1 }), 403, 'forbidden');
    const t = await team(org, 'Toronto');
    await join(org, t, staff, 'member'); // a plain member still leads nothing
    expectError(await createTeam(org, staff.token, { name: 'X', parent_team_id: t.id }), 403, 'forbidden');
  });

  it('400 on bad bodies', async () => {
    const org = await newOrg();
    const tok = org.owner.token;
    for (const body of [
      {},
      { name: '' },
      { name: '   ' },
      { name: 'x'.repeat(201) },
      { name: 1 },
      { name: 'X', parent_team_id: 5 },
      { name: 'X', extra: true },
    ]) {
      expectError(await createTeam(org, tok, body), 400, 'validation_error');
    }
    expect((await createTeam(org, tok, { name: 'x'.repeat(200) })).statusCode).toBe(201);
  });

  it('parent unknown, malformed or of another org → 404', async () => {
    const org = await newOrg();
    const other = await newOrg();
    const foreign = await team(other, 'Elsewhere');
    for (const parent of [UNKNOWN_ID, 'not-a-uuid', foreign.id]) {
      expectError(await createTeam(org, org.owner.token, { name: 'X', parent_team_id: parent }), 404, 'not_found');
    }
  });

  it('teams nest 5 levels deep; a 6th level → 400 team_too_deep', async () => {
    const org = await newOrg();
    let parent: Team | null = null;
    for (let level = 1; level <= 5; level++) parent = await team(org, `L${level}`, parent);
    const res = await createTeam(org, org.owner.token, { name: 'L6', parent_team_id: parent!.id });
    expectError(res, 400, 'team_too_deep');
  });

  it('a lead creates child teams anywhere under the team they lead, but not roots or elsewhere', async () => {
    const org = await newOrg();
    const lead = await org.staff('Lead');
    const tor = await team(org, 'Toronto');
    const music = await team(org, 'Music', tor);
    const ott = await team(org, 'Ottawa');
    await join(org, tor, lead, 'lead');
    const jazz = await team(org, 'Jazz', music, lead.token); // under a descendant
    expect(jazz.parent_team_id).toBe(music.id);
    await team(org, 'Sports', tor, lead.token); // under their own team
    expectError(await createTeam(org, lead.token, { name: 'Root' }), 403, 'forbidden');
    expectError(await createTeam(org, lead.token, { name: 'X', parent_team_id: ott.id }), 403, 'forbidden');
    // A lead of Music only cannot create under Toronto (access never flows up).
    const musicLead = await org.staff('Music lead');
    await join(org, music, musicLead, 'lead');
    expectError(await createTeam(org, musicLead.token, { name: 'X', parent_team_id: tor.id }), 403, 'forbidden');
    expect((await createTeam(org, musicLead.token, { name: 'Y', parent_team_id: music.id })).statusCode).toBe(201);
  });
});

describe('GET /api/orgs/{orgId}/teams', () => {
  it('any member lists every team, oldest first, paginated; non-member 404', async () => {
    const org = await newOrg();
    const staff = await org.staff();
    const a = await team(org, 'A');
    const b = await team(org, 'B', a);
    const c = await team(org, 'C');
    const first = await req('GET', `${org.base}/teams?limit=2`, staff.token);
    expect(first.statusCode, first.body).toBe(200);
    expect(Object.keys(first.json()).sort()).toEqual(['items', 'next_cursor']);
    expect(first.json().items).toEqual([a, b]);
    const cursor = encodeURIComponent(first.json().next_cursor);
    const second = await req('GET', `${org.base}/teams?limit=2&cursor=${cursor}`, staff.token);
    expect(second.json()).toEqual({ items: [c], next_cursor: null });
    expectError(await req('GET', `${org.base}/teams`, (await person()).token), 404, 'not_found');
    expectError(await req('GET', `${org.base}/teams`), 401, 'unauthenticated');
    expectError(await req('GET', `${org.base}/teams?limit=0`, staff.token), 400, 'validation_error');
  });
});

describe('PATCH /api/orgs/{orgId}/teams/{teamId}', () => {
  it('owner renames and moves a team; null makes it a root; empty body is a no-op', async () => {
    const org = await newOrg();
    const a = await team(org, 'A');
    const b = await team(org, 'B');
    const renamed = await req('PATCH', `${org.base}/teams/${b.id}`, org.owner.token, { name: 'Bee' });
    expect(renamed.statusCode, renamed.body).toBe(200);
    expect(renamed.json()).toEqual({ team: { ...b, name: 'Bee' } });
    const moved = await req('PATCH', `${org.base}/teams/${b.id}`, org.owner.token, { parent_team_id: a.id });
    expect(moved.json().team).toEqual({ ...b, name: 'Bee', parent_team_id: a.id });
    const both = await req('PATCH', `${org.base}/teams/${b.id}`, org.owner.token, { name: 'B', parent_team_id: null });
    expect(both.json().team).toEqual(b);
    const noop = await req('PATCH', `${org.base}/teams/${b.id}`, org.owner.token, {});
    expect(noop.statusCode).toBe(200);
    expect(noop.json().team).toEqual(b);
  });

  it('401 → 404 (unknown, malformed, other org) → 403 (staff, lead) → 400', async () => {
    const org = await newOrg();
    const other = await newOrg();
    const foreign = await team(other, 'F');
    const a = await team(org, 'A');
    const lead = await org.staff();
    await join(org, a, lead, 'lead');
    expectError(await req('PATCH', `${org.base}/teams/${a.id}`, undefined, { name: 'X' }), 401, 'unauthenticated');
    for (const id of [UNKNOWN_ID, 'nope', foreign.id]) {
      expectError(await req('PATCH', `${org.base}/teams/${id}`, org.owner.token, { name: 'X' }), 404, 'not_found');
    }
    expectError(await req('PATCH', `${org.base}/teams/${a.id}`, lead.token, { name: 'X' }), 403, 'forbidden');
    expectError(await req('PATCH', `${org.base}/teams/${a.id}`, lead.token, { bad: 1 }), 403, 'forbidden');
    expectError(
      await req('PATCH', `${org.base}/teams/${a.id}`, org.owner.token, { name: '' }),
      400,
      'validation_error',
    );
    expectError(
      await req('PATCH', `${org.base}/teams/${a.id}`, org.owner.token, { parent_team_id: UNKNOWN_ID }),
      404,
      'not_found',
    );
    expectError(
      await req('PATCH', `${org.base}/teams/${a.id}`, org.owner.token, { parent_team_id: foreign.id }),
      404,
      'not_found',
    );
  });

  it('parent = itself or a descendant → 400 team_cycle', async () => {
    const org = await newOrg();
    const a = await team(org, 'A');
    const b = await team(org, 'B', a);
    const c = await team(org, 'C', b);
    for (const parent of [a, b, c]) {
      expectError(
        await req('PATCH', `${org.base}/teams/${a.id}`, org.owner.token, { parent_team_id: parent.id }),
        400,
        'team_cycle',
      );
    }
  });

  it('a move that would put any team below level 5 → 400 team_too_deep; exactly 5 is fine', async () => {
    const org = await newOrg();
    const l1 = await team(org, 'L1');
    const l2 = await team(org, 'L2', l1);
    const l3 = await team(org, 'L3', l2);
    // A subtree 3 deep: X > Y > Z.
    const x = await team(org, 'X');
    const y = await team(org, 'Y', x);
    await team(org, 'Z', y);
    const tooDeep = await req('PATCH', `${org.base}/teams/${x.id}`, org.owner.token, { parent_team_id: l3.id });
    expectError(tooDeep, 400, 'team_too_deep'); // Z would be level 6
    const fits = await req('PATCH', `${org.base}/teams/${x.id}`, org.owner.token, { parent_team_id: l2.id });
    expect(fits.statusCode, fits.body).toBe(200); // Z at level 5
  });

  it('two owners moving A under B and B under A at once → one 200, one 400 team_cycle (no deadlock)', async () => {
    const before = transactionRetryCount();
    for (let i = 0; i < 10; i++) {
      const org = await newOrg();
      const a = await team(org, 'A');
      const b = await team(org, 'B');
      const [r1, r2] = await Promise.all([
        req('PATCH', `${org.base}/teams/${a.id}`, org.owner.token, { parent_team_id: b.id }),
        req('PATCH', `${org.base}/teams/${b.id}`, org.owner.token, { parent_team_id: a.id }),
      ]);
      expect([r1.statusCode, r2.statusCode].sort()).toEqual([200, 400]);
      expect([r1, r2].find((r) => r.statusCode === 400)!.json().error.code).toBe('team_cycle');
      const { rows } = await pool.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM teams WHERE org_id = $1 AND parent_team_id IS NULL',
        [org.orgId],
      );
      expect(rows[0]!.n).toBe(1); // a tree, not a loop
    }
    expect(transactionRetryCount()).toBe(before);
  });
});

describe('DELETE /api/orgs/{orgId}/teams/{teamId}', () => {
  it('owner deletes an empty team → 204; its memberships go with it', async () => {
    const org = await newOrg();
    const staff = await org.staff();
    const a = await team(org, 'A');
    await join(org, a, staff);
    const res = await req('DELETE', `${org.base}/teams/${a.id}`, org.owner.token);
    expect(res.statusCode, res.body).toBe(204);
    expectError(await req('GET', `${org.base}/teams/${a.id}/members`, org.owner.token), 404, 'not_found');
    const { rows } = await pool.query('SELECT 1 FROM team_memberships WHERE team_id = $1', [a.id]);
    expect(rows).toHaveLength(0);
    expect(await req('GET', `${org.base}/teams`, staff.token).then((r) => r.json().items)).toEqual([]);
  });

  it('a team with child teams or with events (any status) → 409 team_not_empty', async () => {
    const org = await newOrg();
    const a = await team(org, 'A');
    await team(org, 'B', a);
    expectError(await req('DELETE', `${org.base}/teams/${a.id}`, org.owner.token), 409, 'team_not_empty');
    const c = await team(org, 'C');
    const e = await event(org, c);
    await pool.query("UPDATE events SET status = 'cancelled' WHERE id = $1", [e.id]);
    expectError(await req('DELETE', `${org.base}/teams/${c.id}`, org.owner.token), 409, 'team_not_empty');
  });

  it('401 → 404 → 403 for staff and leads', async () => {
    const org = await newOrg();
    const a = await team(org, 'A');
    const lead = await org.staff();
    await join(org, a, lead, 'lead');
    expectError(await req('DELETE', `${org.base}/teams/${a.id}`), 401, 'unauthenticated');
    expectError(await req('DELETE', `${org.base}/teams/${UNKNOWN_ID}`, org.owner.token), 404, 'not_found');
    expectError(await req('DELETE', `${org.base}/teams/${a.id}`, lead.token), 403, 'forbidden');
    expectError(await req('DELETE', `${org.base}/teams/${a.id}`, (await person()).token), 404, 'not_found');
  });

  it('team delete racing an event create on that team: never an event on a deleted team (no deadlock)', async () => {
    const before = transactionRetryCount();
    for (let i = 0; i < 10; i++) {
      const org = await newOrg();
      const a = await team(org, 'A');
      const [del, create] = await Promise.all([
        req('DELETE', `${org.base}/teams/${a.id}`, org.owner.token),
        req('POST', `${org.base}/events`, org.owner.token, { ...EVENT_BODY, team_id: a.id }),
      ]);
      if (del.statusCode === 204) {
        expectError(create, 404, 'not_found');
      } else {
        expectError(del, 409, 'team_not_empty');
        expect(create.statusCode).toBe(201);
      }
    }
    expect(transactionRetryCount()).toBe(before);
  });
});

describe('GET /api/orgs/{orgId}/teams/{teamId}/members', () => {
  it('any org member lists {user, role} in join order; non-member and unknown team 404', async () => {
    const org = await newOrg();
    const a = await team(org, 'A');
    const s1 = await org.staff('One');
    const s2 = await org.staff('Two');
    await join(org, a, s1, 'lead');
    await join(org, a, s2, 'member');
    const res = await req('GET', `${org.base}/teams/${a.id}/members`, s2.token);
    expect(res.statusCode, res.body).toBe(200);
    const items = res.json().items as { user: Record<string, unknown>; role: string }[];
    expect(items.map((m) => [m.user.id, m.role])).toEqual([
      [s1.id, 'lead'],
      [s2.id, 'member'],
    ]);
    expect(Object.keys(items[0]!).sort()).toEqual(['role', 'user']);
    expect(Object.keys(items[0]!.user).sort()).toEqual(['created_at', 'email', 'id', 'name']);
    expect(res.json().next_cursor).toBeNull();
    expectError(await req('GET', `${org.base}/teams/${a.id}/members`, (await person()).token), 404, 'not_found');
    expectError(await req('GET', `${org.base}/teams/${UNKNOWN_ID}/members`, s1.token), 404, 'not_found');
  });
});

describe('POST /api/orgs/{orgId}/teams/{teamId}/members', () => {
  it('owner adds an org member → 201 {team_id, user, role}', async () => {
    const org = await newOrg();
    const a = await team(org, 'A');
    const staff = await org.staff();
    const res = await addToTeam(org, a, org.owner.token, staff.id, 'lead');
    expect(res.statusCode, res.body).toBe(201);
    expect(Object.keys(res.json()).sort()).toEqual(['role', 'team_id', 'user']);
    expect(res.json()).toMatchObject({ team_id: a.id, role: 'lead', user: { id: staff.id, email: staff.email } });
    // Owners can belong to teams too.
    expect((await addToTeam(org, a, org.owner.token, org.owner.id, 'member')).statusCode).toBe(201);
  });

  it('user not in the org (registered, unknown, malformed) → 404 (rule 1)', async () => {
    const org = await newOrg();
    const a = await team(org, 'A');
    const outsider = await person();
    for (const id of [outsider.id, UNKNOWN_ID, 'nope']) {
      expectError(await addToTeam(org, a, org.owner.token, id, 'member'), 404, 'not_found');
    }
  });

  it('already in the team, whatever the role → 409 already_member', async () => {
    const org = await newOrg();
    const a = await team(org, 'A');
    const staff = await org.staff();
    await join(org, a, staff, 'member');
    expectError(await addToTeam(org, a, org.owner.token, staff.id, 'member'), 409, 'already_member');
    expectError(await addToTeam(org, a, org.owner.token, staff.id, 'lead'), 409, 'already_member');
  });

  it('401 → 404 → 403 (staff, lead elsewhere) → 400', async () => {
    const org = await newOrg();
    const a = await team(org, 'A');
    const b = await team(org, 'B');
    const staff = await org.staff();
    const leadB = await org.staff();
    await join(org, b, leadB, 'lead');
    expectError(await req('POST', `${org.base}/teams/${a.id}/members`, undefined, {}), 401, 'unauthenticated');
    expectError(await addToTeam(org, { ...a, id: UNKNOWN_ID }, org.owner.token, staff.id, 'member'), 404, 'not_found');
    expectError(await addToTeam(org, a, staff.token, staff.id, 'member'), 403, 'forbidden');
    expectError(await req('POST', `${org.base}/teams/${a.id}/members`, leadB.token, { bad: 1 }), 403, 'forbidden');
    for (const body of [
      {},
      { user_id: staff.id },
      { user_id: staff.id, role: 'owner' },
      { user_id: 1, role: 'lead' },
    ]) {
      expectError(
        await req('POST', `${org.base}/teams/${a.id}/members`, org.owner.token, body),
        400,
        'validation_error',
      );
    }
  });

  it('a lead adds members and leads to teams of their subtree, but only users already in that subtree', async () => {
    const org = await newOrg();
    const tor = await team(org, 'Toronto');
    const music = await team(org, 'Music', tor);
    const ott = await team(org, 'Ottawa');
    const lead = await org.staff('Lead');
    const inTor = await org.staff('In Toronto');
    const inOtt = await org.staff('In Ottawa');
    const noTeam = await org.staff('No team');
    await join(org, tor, lead, 'lead');
    await join(org, tor, inTor);
    await join(org, ott, inOtt);
    // Into a descendant, as lead.
    expect((await addToTeam(org, music, lead.token, inTor.id, 'lead')).statusCode).toBe(201);
    // First team: only an owner can.
    expectError(await addToTeam(org, music, lead.token, noTeam.id, 'member'), 403, 'forbidden');
    // In a team, but not one of this subtree.
    expectError(await addToTeam(org, music, lead.token, inOtt.id, 'member'), 403, 'forbidden');
    // A team outside their subtree.
    expectError(await addToTeam(org, ott, lead.token, inTor.id, 'member'), 403, 'forbidden');
    // inTor now leads Music; they can't pull in someone who is only in Toronto (above Music).
    const onlyTor = await org.staff('Only Toronto');
    await join(org, tor, onlyTor);
    expectError(await addToTeam(org, music, inTor.token, onlyTor.id, 'member'), 403, 'forbidden');
  });
});

describe('DELETE /api/orgs/{orgId}/teams/{teamId}/members/{userId}', () => {
  it('owner removes anyone → 204, even from their last team', async () => {
    const org = await newOrg();
    const a = await team(org, 'A');
    const staff = await org.staff();
    await join(org, a, staff);
    expect((await removeFromTeam(org, a, org.owner.token, staff.id)).statusCode).toBe(204);
    expectError(await removeFromTeam(org, a, org.owner.token, staff.id), 404, 'not_found');
  });

  it('404 for a user not in the team; 403 for staff and for leads outside the subtree', async () => {
    const org = await newOrg();
    const a = await team(org, 'A');
    const b = await team(org, 'B');
    const inA = await org.staff();
    const leadB = await org.staff();
    await join(org, a, inA);
    await join(org, b, leadB, 'lead');
    expectError(await removeFromTeam(org, a, org.owner.token, leadB.id), 404, 'not_found');
    expectError(await removeFromTeam(org, a, org.owner.token, 'nope'), 404, 'not_found');
    expectError(await removeFromTeam(org, a, inA.token, inA.id), 403, 'forbidden');
    expectError(await removeFromTeam(org, a, leadB.token, inA.id), 403, 'forbidden');
    expectError(await req('DELETE', `${org.base}/teams/${a.id}/members/${inA.id}`), 401, 'unauthenticated');
  });

  it("a lead removes from their subtree, never from someone's last team (themselves included)", async () => {
    const org = await newOrg();
    const tor = await team(org, 'Toronto');
    const music = await team(org, 'Music', tor);
    const lead = await org.staff('Lead');
    const user = await org.staff('User');
    await join(org, tor, lead, 'lead');
    await join(org, tor, user);
    await join(org, music, user);
    expect((await removeFromTeam(org, music, lead.token, user.id)).statusCode).toBe(204);
    expectError(await removeFromTeam(org, tor, lead.token, user.id), 403, 'forbidden'); // their last team
    expectError(await removeFromTeam(org, tor, lead.token, lead.id), 403, 'forbidden'); // the lead's own last team
    await join(org, music, lead, 'member');
    expect((await removeFromTeam(org, music, lead.token, lead.id)).statusCode).toBe(204);
  });

  it('two leads removing a user from their two teams at once → one 204, one 403; the user keeps a team', async () => {
    const before = transactionRetryCount();
    for (let i = 0; i < 10; i++) {
      const org = await newOrg();
      const a = await team(org, 'A');
      const b = await team(org, 'B');
      const leadA = await org.staff();
      const leadB = await org.staff();
      const user = await org.staff();
      await join(org, a, leadA, 'lead');
      await join(org, b, leadB, 'lead');
      await join(org, a, user);
      await join(org, b, user);
      const [r1, r2] = await Promise.all([
        removeFromTeam(org, a, leadA.token, user.id),
        removeFromTeam(org, b, leadB.token, user.id),
      ]);
      expect([r1.statusCode, r2.statusCode].sort()).toEqual([204, 403]);
      const { rows } = await pool.query('SELECT 1 FROM team_memberships WHERE user_id = $1', [user.id]);
      expect(rows).toHaveLength(1);
    }
    expect(transactionRetryCount()).toBe(before);
  });

  it('removing a user from the org removes them from all its teams', async () => {
    const org = await newOrg();
    const a = await team(org, 'A');
    const b = await team(org, 'B', a);
    const staff = await org.staff();
    await join(org, a, staff, 'lead');
    await join(org, b, staff);
    const res = await req('DELETE', `${org.base}/members/${staff.id}`, org.owner.token);
    expect(res.statusCode).toBe(204);
    const { rows } = await pool.query('SELECT 1 FROM team_memberships WHERE user_id = $1', [staff.id]);
    expect(rows).toHaveLength(0);
    // Re-added to the org, they start with no team (and so see every event again).
    await req('POST', `${org.base}/members`, org.owner.token, { email: staff.email, role: 'staff' });
    expect((await req('GET', `${org.base}/teams/${a.id}/members`, staff.token)).json().items).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------

describe('event visibility by team (rules 3, 4, 7, 8)', () => {
  it('staff in no team see every event; owners see everything whatever their teams', async () => {
    const { org, music, ev } = await toronto();
    const staff = await org.staff();
    const all = sorted(ev.none.id, ev.tor.id, ev.music.id, ev.sports.id);
    expect(await listEventIds(org, staff.token)).toEqual(all);
    await join(org, music, org.owner); // rule 2: changes nothing for owners
    expect(await listEventIds(org, org.owner.token)).toEqual(all);
    expect((await req('GET', `${org.base}/events/${ev.sports.id}`, org.owner.token)).statusCode).toBe(200);
  });

  it('a member of Toronto > Music sees no-team and Music events only; the rest are 404 on every event route', async () => {
    const { org, music, ev } = await toronto();
    const m = await org.staff();
    await join(org, music, m);
    expect(await listEventIds(org, m.token)).toEqual(sorted(ev.none.id, ev.music.id));
    for (const hidden of [ev.tor, ev.sports]) {
      const base = `${org.base}/events/${hidden.id}`;
      expectError(await req('GET', base, m.token), 404, 'not_found');
      expectError(await req('PATCH', base, m.token, { title: 'X' }), 404, 'not_found');
      expectError(await req('PATCH', base, m.token, { bogus: 1 }), 404, 'not_found'); // 404 before 400
      expectError(await req('POST', `${base}/publish`, m.token), 404, 'not_found');
      expectError(
        await req('POST', `${base}/ticket-types`, m.token, { name: 'GA', price_cents: 0, quantity: 1 }),
        404,
        'not_found',
      );
    }
    // Visible ones work as before.
    expect((await req('PATCH', `${org.base}/events/${ev.music.id}`, m.token, { title: 'Ok' })).statusCode).toBe(200);
    expect((await req('PATCH', `${org.base}/events/${ev.none.id}`, m.token, { title: 'Ok' })).statusCode).toBe(200);
    const tt = await req('POST', `${org.base}/events/${ev.music.id}/ticket-types`, m.token, {
      name: 'GA',
      price_cents: 0,
      quantity: 1,
    });
    expect(tt.statusCode).toBe(201);
    const ttId = tt.json().ticket_type.id as string;
    // A ticket type under a hidden event is hidden too.
    const hiddenTt = await req('POST', `${org.base}/events/${ev.sports.id}/ticket-types`, org.owner.token, {
      name: 'GA',
      price_cents: 0,
      quantity: 1,
    });
    const hiddenTtId = hiddenTt.json().ticket_type.id as string;
    expectError(
      await req('PATCH', `${org.base}/events/${ev.sports.id}/ticket-types/${hiddenTtId}`, m.token, { quantity: 2 }),
      404,
      'not_found',
    );
    const ok = await req('PATCH', `${org.base}/events/${ev.music.id}/ticket-types/${ttId}`, m.token, { quantity: 2 });
    expect(ok.statusCode).toBe(200);
  });

  it('a member of Toronto covers the whole subtree; access never flows up or sideways', async () => {
    const { org, tor, sports, ev } = await toronto();
    const t = await org.staff();
    await join(org, tor, t);
    expect(await listEventIds(org, t.token)).toEqual(sorted(ev.none.id, ev.tor.id, ev.music.id, ev.sports.id));
    const s = await org.staff();
    await join(org, sports, s);
    expect(await listEventIds(org, s.token)).toEqual(sorted(ev.none.id, ev.sports.id));
  });

  it('a staff member removed from their last team sees every event again (rule 3)', async () => {
    const { org, music, ev } = await toronto();
    const m = await org.staff();
    await join(org, music, m);
    expectError(await req('GET', `${org.base}/events/${ev.tor.id}`, m.token), 404, 'not_found');
    expect((await removeFromTeam(org, music, org.owner.token, m.id)).statusCode).toBe(204);
    expect((await req('GET', `${org.base}/events/${ev.tor.id}`, m.token)).statusCode).toBe(200);
  });

  it('every event object carries team_id, public routes included', async () => {
    const { org, music, ev } = await toronto();
    expect(ev.music.team_id).toBe(music.id);
    expect(ev.none.team_id).toBeNull();
    const tt = await req('POST', `${org.base}/events/${ev.music.id}/ticket-types`, org.owner.token, {
      name: 'GA',
      price_cents: 0,
      quantity: 1,
    });
    expect(tt.statusCode).toBe(201);
    await req('POST', `${org.base}/events/${ev.music.id}/publish`, org.owner.token);
    const pub = await req('GET', `/api/events/${ev.music.id}`);
    expect(pub.json().event.team_id).toBe(music.id);
  });

  it("a staff member's write waiting on the event lock re-checks their teams: added to a team meanwhile → 404", async () => {
    const { org, music, ev } = await toronto();
    const staff = await org.staff();
    const client = await pool.connect();
    await client.query('BEGIN');
    await client.query('SELECT 1 FROM events WHERE id = $1 FOR UPDATE', [ev.tor.id]);
    const pending = req('PATCH', `${org.base}/events/${ev.tor.id}`, staff.token, { title: 'Late' });
    for (let i = 0; i < 300; i++) {
      const { rows } = await pool.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
      );
      if (rows[0]!.n >= 1) break;
      await new Promise((r) => setTimeout(r, 10));
    }
    await join(org, music, staff); // commits while the write waits: Toronto is no longer theirs
    await client.query('COMMIT');
    client.release();
    expectError(await pending, 404, 'not_found');
    const after = await req('GET', `${org.base}/events/${ev.tor.id}`, org.owner.token);
    expect(after.json().event.title).toBe('Toronto');
  });
});

describe('events and teams: team_id on create', () => {
  it('owners and staff in no team set any team of the org; staff in teams only teams they cover, or none', async () => {
    const { org, tor, music, sports } = await toronto();
    const free = await org.staff();
    expect((await event(org, sports, free.token)).team_id).toBe(sports.id);
    const m = await org.staff();
    await join(org, music, m);
    expect((await event(org, music, m.token)).team_id).toBe(music.id);
    expect((await event(org, null, m.token)).team_id).toBeNull();
    for (const t of [tor, sports]) {
      const res = await req('POST', `${org.base}/events`, m.token, { ...EVENT_BODY, team_id: t.id });
      expectError(res, 403, 'forbidden');
    }
  });

  it('team_id of another org, unknown or malformed → 404; not a string → 400', async () => {
    const org = await newOrg();
    const other = await newOrg();
    const foreign = await team(other, 'F');
    for (const id of [foreign.id, UNKNOWN_ID, 'not-a-uuid']) {
      const res = await req('POST', `${org.base}/events`, org.owner.token, { ...EVENT_BODY, team_id: id });
      expectError(res, 404, 'not_found');
    }
    const bad = await req('POST', `${org.base}/events`, org.owner.token, { ...EVENT_BODY, team_id: 7 });
    expectError(bad, 400, 'validation_error');
  });
});

describe("events and teams: changing an event's team_id", () => {
  const patch = (org: Org, e: Event, token: Token, body: unknown) =>
    req('PATCH', `${org.base}/events/${e.id}`, token, body);

  it('owner moves an event to any team or to no team', async () => {
    const { org, sports, ev } = await toronto();
    const moved = await patch(org, ev.music, org.owner.token, { team_id: sports.id });
    expect(moved.statusCode, moved.body).toBe(200);
    expect(moved.json().event.team_id).toBe(sports.id);
    const cleared = await patch(org, ev.music, org.owner.token, { team_id: null });
    expect(cleared.json().event.team_id).toBeNull();
  });

  it('a lead of both the current and the new team may move it; never to or from no team', async () => {
    const { org, tor, music, sports, ev } = await toronto();
    const torLead = await org.staff();
    await join(org, tor, torLead, 'lead');
    const ok = await patch(org, ev.music, torLead.token, { team_id: sports.id });
    expect(ok.statusCode, ok.body).toBe(200);
    expectError(await patch(org, ev.music, torLead.token, { team_id: null }), 403, 'forbidden');
    expectError(await patch(org, ev.none, torLead.token, { team_id: music.id }), 403, 'forbidden');
    // Lead of Music only: leads the current team but not Sports.
    const musicLead = await org.staff();
    await join(org, music, musicLead, 'lead');
    expectError(await patch(org, ev.tor, musicLead.token, { team_id: music.id }), 404, 'not_found'); // can't see it
    const e = await event(org, music);
    expectError(await patch(org, e, musicLead.token, { team_id: sports.id }), 403, 'forbidden');
  });

  it('anyone else who can see the event → 403; sending the current team_id is no change', async () => {
    const { org, music, sports, ev } = await toronto();
    const free = await org.staff(); // no team: sees all, may set any team on create, but not change one
    expectError(await patch(org, ev.music, free.token, { team_id: sports.id }), 403, 'forbidden');
    const m = await org.staff();
    await join(org, music, m);
    expectError(await patch(org, ev.music, m.token, { team_id: sports.id }), 403, 'forbidden');
    const same = await patch(org, ev.music, m.token, { team_id: music.id, title: 'Same team' });
    expect(same.statusCode, same.body).toBe(200);
    expect(same.json().event).toMatchObject({ team_id: music.id, title: 'Same team' });
  });

  it('unknown team → 404; a cancelled event → 409 event_cancelled after the team checks', async () => {
    const { org, sports, ev } = await toronto();
    expectError(await patch(org, ev.music, org.owner.token, { team_id: UNKNOWN_ID }), 404, 'not_found');
    await pool.query("UPDATE events SET status = 'cancelled' WHERE id = $1", [ev.music.id]);
    expectError(await patch(org, ev.music, org.owner.token, { team_id: sports.id }), 409, 'event_cancelled');
  });
});

// ---------------------------------------------------------------------------------------------------------------------

describe('webhooks for team leads', () => {
  const hooks = (org: Org) => `${org.base}/webhooks`;
  const createHook = (org: Org, token: Token) =>
    req('POST', hooks(org), token, { url: `https://${HOOK_HOST}/h`, events: ['event.cancelled'] });

  async function hookId(org: Org, token: Token): Promise<string> {
    const res = await createHook(org, token);
    expect(res.statusCode, res.body).toBe(201);
    return res.json().webhook.id as string;
  }

  /** Which webhooks an emit for this event fans out to. */
  async function receivers(org: Org, eventId: string): Promise<string[]> {
    const id = await withTransaction((c) => emit(c, org.orgId, eventId, 'event.cancelled', { event: { id: eventId } }));
    if (!id) return [];
    const { rows } = await pool.query<{ webhook_id: string }>(
      'SELECT webhook_id FROM webhook_deliveries WHERE event_id = $1',
      [id],
    );
    return rows.map((r) => r.webhook_id).sort();
  }

  it('a lead creates, lists and deletes only their own webhooks; owners see all; others 403', async () => {
    const { org, tor, music } = await toronto();
    const lead = await org.staff();
    const lead2 = await org.staff();
    const member = await org.staff();
    await join(org, tor, lead, 'lead');
    await join(org, music, lead2, 'lead');
    await join(org, music, member);
    const ownerHook = await hookId(org, org.owner.token);
    const leadHook = await hookId(org, lead.token);
    const lead2Hook = await hookId(org, lead2.token);
    const ids = async (token: Token) =>
      ((await req('GET', hooks(org), token)).json().items as { id: string }[]).map((w) => w.id).sort();
    expect(await ids(lead.token)).toEqual([leadHook]);
    expect(await ids(org.owner.token)).toEqual(sorted(ownerHook, leadHook, lead2Hook));
    // Someone else's webhook is invisible to a lead.
    for (const other of [ownerHook, lead2Hook]) {
      expectError(await req('DELETE', `${hooks(org)}/${other}`, lead.token), 404, 'not_found');
      expectError(await req('GET', `${hooks(org)}/${other}/deliveries`, lead.token), 404, 'not_found');
    }
    expect((await req('GET', `${hooks(org)}/${leadHook}/deliveries`, lead.token)).statusCode).toBe(200);
    // Members and staff in no team manage no webhooks.
    expectError(await createHook(org, member.token), 403, 'forbidden');
    expectError(await req('GET', hooks(org), member.token), 403, 'forbidden');
    expectError(await req('DELETE', `${hooks(org)}/${leadHook}`, member.token), 403, 'forbidden');
    // An owner can delete a lead's webhook; a lead deletes their own.
    expect((await req('DELETE', `${hooks(org)}/${lead2Hook}`, org.owner.token)).statusCode).toBe(204);
    expect((await req('DELETE', `${hooks(org)}/${leadHook}`, lead.token)).statusCode).toBe(204);
    expect(await ids(org.owner.token)).toEqual([ownerHook]);
  });

  it("a lead's webhook receives only events they lead at fire time; owner webhooks receive everything", async () => {
    const { org, tor, music, ev } = await toronto();
    const musicLead = await org.staff();
    await join(org, music, musicLead, 'lead');
    const ownerHook = await hookId(org, org.owner.token);
    const leadHook = await hookId(org, musicLead.token);
    expect(await receivers(org, ev.music.id)).toEqual(sorted(ownerHook, leadHook));
    expect(await receivers(org, ev.tor.id)).toEqual([ownerHook]); // never up
    expect(await receivers(org, ev.sports.id)).toEqual([ownerHook]); // never sideways
    expect(await receivers(org, ev.none.id)).toEqual([ownerHook]); // nobody leads a no-team event
    // A lead of Toronto receives the whole subtree.
    const torLead = await org.staff();
    await join(org, tor, torLead, 'lead');
    const torHook = await hookId(org, torLead.token);
    expect(await receivers(org, ev.sports.id)).toEqual(sorted(ownerHook, torHook));
    // Decided when the event fires: moving the event changes who receives it.
    await req('PATCH', `${org.base}/events/${ev.sports.id}`, org.owner.token, { team_id: music.id });
    expect(await receivers(org, ev.sports.id)).toEqual(sorted(ownerHook, leadHook, torHook));
  });

  it('a lead removed from their team keeps the webhook, which receives nothing until they lead again', async () => {
    const { org, music, ev } = await toronto();
    const lead = await org.staff();
    await join(org, music, lead, 'lead');
    const other = await team(org, 'Other');
    await join(org, other, lead, 'member'); // so removing them from Music isn't their last team
    const leadHook = await hookId(org, lead.token);
    expect((await removeFromTeam(org, music, org.owner.token, lead.id)).statusCode).toBe(204);
    expect(await receivers(org, ev.music.id)).toEqual([]);
    const { rows } = await pool.query('SELECT 1 FROM webhooks WHERE id = $1 AND deleted_at IS NULL', [leadHook]);
    expect(rows).toHaveLength(1);
    // No longer a lead: they can't manage webhooks (D-065), but the webhook stays.
    expectError(await req('GET', hooks(org), lead.token), 403, 'forbidden');
    await join(org, music, lead, 'lead');
    expect(await receivers(org, ev.music.id)).toEqual([leadHook]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------

describe('data from before CR-1 (old format)', () => {
  it('events and webhooks inserted without the new columns still read, list, update and receive', async () => {
    const org = await newOrg();
    // Written the way the pre-CR-1 code wrote them: no team_id, no lead_user_id.
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO events (org_id, title, description, timezone, starts_at_local, ends_at_local, starts_at, ends_at)
       VALUES ($1, 'Old', '', 'UTC', '2027-01-01T10:00', '2027-01-01T11:00',
               '2027-01-01T10:00:00Z', '2027-01-01T11:00:00Z')
       RETURNING id`,
      [org.orgId],
    );
    const oldId = rows[0]!.id;
    const hook = await pool.query<{ id: string }>(
      `INSERT INTO webhooks (org_id, url, events, secret) VALUES ($1, 'https://${HOOK_HOST}/old', '{event.cancelled}', $2)
       RETURNING id`,
      [org.orgId, 'a'.repeat(64)],
    );
    const got = await req('GET', `${org.base}/events/${oldId}`, org.owner.token);
    expect(got.statusCode, got.body).toBe(200);
    expect(got.json().event.team_id).toBeNull();
    // Visible to staff in a team, since it belongs to no team.
    const t = await team(org, 'T');
    const staff = await org.staff();
    await join(org, t, staff);
    expect(await listEventIds(org, staff.token)).toEqual([oldId]);
    const upd = await req('PATCH', `${org.base}/events/${oldId}`, staff.token, { title: 'Old, renamed' });
    expect(upd.statusCode, upd.body).toBe(200);
    expect(upd.json().event).toMatchObject({ title: 'Old, renamed', team_id: null });
    // An old-format create request (no team_id) still works.
    const created = await req('POST', `${org.base}/events`, staff.token, EVENT_BODY);
    expect(created.statusCode).toBe(201);
    expect(created.json().event.team_id).toBeNull();
    // The old webhook is an org-wide (owner) webhook: listed for the owner and receives events.
    const list = await req('GET', `${org.base}/webhooks`, org.owner.token);
    expect((list.json().items as { id: string }[]).map((w) => w.id)).toEqual([hook.rows[0]!.id]);
    const fired = await withTransaction((c) => emit(c, org.orgId, oldId, 'event.cancelled', { event: {} }));
    expect(fired).not.toBeNull();
  });
});

describe('no deadlocks between team changes, member removal and event writes', () => {
  it('a parallel mix finishes with no 5xx and zero transaction retries', async () => {
    const before = transactionRetryCount();
    const { org, tor, music, sports, ev } = await toronto();
    const people = await Promise.all([org.staff(), org.staff(), org.staff(), org.staff()]);
    for (const p of people) await join(org, tor, p);
    const ops: Promise<LightMyRequestResponse>[] = [];
    for (let i = 0; i < 4; i++) {
      const p = people[i]!;
      ops.push(addToTeam(org, music, org.owner.token, p.id, 'member'));
      ops.push(req('PATCH', `${org.base}/events/${ev.music.id}`, p.token, { title: `T${i}` }));
      ops.push(req('PATCH', `${org.base}/events/${ev.sports.id}`, p.token, { description: `D${i}` }));
      ops.push(req('POST', `${org.base}/events`, p.token, { ...EVENT_BODY, team_id: sports.id }));
      ops.push(req('PATCH', `${org.base}/teams/${sports.id}`, org.owner.token, { name: `S${i}` }));
      ops.push(createTeam(org, org.owner.token, { name: `N${i}`, parent_team_id: tor.id }));
    }
    ops.push(req('DELETE', `${org.base}/members/${people[0]!.id}`, org.owner.token));
    ops.push(removeFromTeam(org, tor, org.owner.token, people[1]!.id));
    const results = await Promise.all(ops);
    for (const r of results) expect(r.statusCode, r.body).toBeLessThan(500);
    expect(transactionRetryCount()).toBe(before);
  });
});

// ---------------------------------------------------------------------------------------------------------------------

describe('precedence: references are checked before unrelated field validation (D-062)', () => {
  const eventRow = async (id: string) =>
    (await pool.query('SELECT title, team_id, updated_at FROM events WHERE id = $1', [id])).rows[0];
  const count = async (sql: string, params: unknown[]) =>
    (await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${sql}`, params)).rows[0]!.n;

  it('event PATCH with a cross-org team_id and an invalid title → 404, nothing changes', async () => {
    const { org, ev } = await toronto();
    const foreign = await team(await newOrg(), 'Elsewhere');
    const before = await eventRow(ev.music.id);
    const res = await req('PATCH', `${org.base}/events/${ev.music.id}`, org.owner.token, {
      team_id: foreign.id,
      title: '',
    });
    expectError(res, 404, 'not_found');
    expect(await eventRow(ev.music.id)).toEqual(before);
  });

  it('a forbidden reassignment with an unrelated invalid field → 403, nothing changes', async () => {
    const { org, music, sports, ev } = await toronto();
    const m = await org.staff();
    await join(org, music, m);
    const before = await eventRow(ev.music.id);
    for (const body of [
      { team_id: sports.id, title: '' },
      { team_id: sports.id, starts_at_local: 'not a time' },
      { team_id: sports.id, unknown_field: true },
    ]) {
      expectError(await req('PATCH', `${org.base}/events/${ev.music.id}`, m.token, body), 403, 'forbidden');
    }
    expect(await eventRow(ev.music.id)).toEqual(before);
  });

  it('event create with a cross-org team_id and an invalid title → 404; with a team the caller may not use → 403', async () => {
    const { org, tor, music } = await toronto();
    const foreign = await team(await newOrg(), 'Elsewhere');
    const n = await count('events WHERE org_id = $1', [org.orgId]);
    const bad = { ...EVENT_BODY, title: '' };
    expectError(
      await req('POST', `${org.base}/events`, org.owner.token, { ...bad, team_id: foreign.id }),
      404,
      'not_found',
    );
    const m = await org.staff();
    await join(org, music, m);
    expectError(await req('POST', `${org.base}/events`, m.token, { ...bad, team_id: tor.id }), 403, 'forbidden');
    expect(await count('events WHERE org_id = $1', [org.orgId])).toBe(n);
  });

  it('team create with a cross-org parent_team_id and an invalid name → 404; a lead creating a root with a bad name → 403', async () => {
    const org = await newOrg();
    const foreign = await team(await newOrg(), 'Elsewhere');
    const res = await createTeam(org, org.owner.token, { name: '', parent_team_id: foreign.id });
    expectError(res, 404, 'not_found');
    const t = await team(org, 'T');
    const lead = await org.staff();
    await join(org, t, lead, 'lead');
    expectError(await createTeam(org, lead.token, { name: '' }), 403, 'forbidden');
    expectError(await createTeam(org, lead.token, { name: 'x'.repeat(300), parent_team_id: null }), 403, 'forbidden');
    expect(await count('teams WHERE org_id = $1', [org.orgId])).toBe(1);
  });

  it('team PATCH with a cross-org parent_team_id and an invalid name → 404, nothing changes', async () => {
    const org = await newOrg();
    const t = await team(org, 'T');
    const foreign = await team(await newOrg(), 'Elsewhere');
    const res = await req('PATCH', `${org.base}/teams/${t.id}`, org.owner.token, {
      parent_team_id: foreign.id,
      name: '',
    });
    expectError(res, 404, 'not_found');
    expect((await req('GET', `${org.base}/teams`, org.owner.token)).json().items).toEqual([t]);
  });

  it('team member add with a non-org user_id and an invalid role → 404; a lead adding a first-timer with a bad role → 403', async () => {
    const org = await newOrg();
    const t = await team(org, 'T');
    const outsider = await person();
    for (const userId of [outsider.id, UNKNOWN_ID, 'nope']) {
      expectError(
        await req('POST', `${org.base}/teams/${t.id}/members`, org.owner.token, { user_id: userId, role: 'boss' }),
        404,
        'not_found',
      );
    }
    const lead = await org.staff();
    await join(org, t, lead, 'lead');
    const fresh = await org.staff();
    expectError(
      await req('POST', `${org.base}/teams/${t.id}/members`, lead.token, { user_id: fresh.id, role: 'boss' }),
      403,
      'forbidden',
    );
    expect(await count('team_memberships WHERE team_id = $1', [t.id])).toBe(1);
  });

  it('keeps 401 first, and 400 for malformed JSON or a wrong-typed reference', async () => {
    const { org, ev } = await toronto();
    const foreign = await team(await newOrg(), 'Elsewhere');
    expectError(
      await req('PATCH', `${org.base}/events/${ev.music.id}`, undefined, { team_id: foreign.id }),
      401,
      'unauthenticated',
    );
    const malformed = await app.inject({
      method: 'PATCH',
      url: `${org.base}/events/${ev.music.id}`,
      headers: { ...authHeader(org.owner.token), 'content-type': 'application/json' },
      payload: `{"team_id": "${foreign.id}", "title": `,
    });
    expectError(malformed, 400, 'validation_error');
    for (const body of [{ team_id: 7, title: '' }, { team_id: ['x'] }]) {
      expectError(
        await req('PATCH', `${org.base}/events/${ev.music.id}`, org.owner.token, body),
        400,
        'validation_error',
      );
    }
    expectError(await createTeam(org, org.owner.token, { name: '', parent_team_id: 5 }), 400, 'validation_error');
    const t = (await req('GET', `${org.base}/teams`, org.owner.token)).json().items[0] as Team;
    expectError(
      await req('POST', `${org.base}/teams/${t.id}/members`, org.owner.token, { user_id: 5, role: 'boss' }),
      400,
      'validation_error',
    );
  });
});

describe('precedence: body references are resolved before the role check (D-083)', () => {
  const count = async (sql: string, params: unknown[]) =>
    (await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${sql}`, params)).rows[0]!.n;
  const membersUrl = (org: Org, t: Team) => `${org.base}/teams/${t.id}/members`;

  it('team create: staff who leads nothing with an unknown or cross-org parent → 404 (was 403)', async () => {
    const org = await newOrg();
    const staff = await org.staff();
    const foreign = await team(await newOrg(), 'Elsewhere');
    for (const parent of [UNKNOWN_ID, foreign.id, 'not-a-uuid']) {
      expectError(await createTeam(org, staff.token, { name: 'X', parent_team_id: parent }), 404, 'not_found');
      expectError(await createTeam(org, staff.token, { name: '', parent_team_id: parent }), 404, 'not_found');
    }
    expect(await count('teams WHERE org_id = $1', [org.orgId])).toBe(0);
  });

  it('team create: 401 first; a known parent the caller may not use → 403; a wrong-typed parent → 400 for an owner, 403 for staff', async () => {
    const org = await newOrg();
    const t = await team(org, 'T');
    const staff = await org.staff();
    expectError(
      await req('POST', `${org.base}/teams`, undefined, { name: 'X', parent_team_id: UNKNOWN_ID }),
      401,
      'unauthenticated',
    );
    expectError(await createTeam(org, staff.token, { name: 'X', parent_team_id: t.id }), 403, 'forbidden');
    expectError(await createTeam(org, staff.token, { name: '', parent_team_id: t.id }), 403, 'forbidden');
    for (const parent of [5, ['x'], { id: t.id }]) {
      expectError(
        await createTeam(org, org.owner.token, { name: 'X', parent_team_id: parent }),
        400,
        'validation_error',
      );
      expectError(await createTeam(org, staff.token, { name: 'X', parent_team_id: parent }), 403, 'forbidden');
    }
    expect(await count('teams WHERE org_id = $1', [org.orgId])).toBe(1);
  });

  it('team invite: a caller who cannot manage the team, with a user_id that is no org member → 404 (was 403)', async () => {
    const org = await newOrg();
    const a = await team(org, 'A');
    const b = await team(org, 'B');
    const staff = await org.staff();
    const leadB = await org.staff();
    await join(org, b, leadB, 'lead');
    const outsider = await person();
    for (const token of [staff.token, leadB.token]) {
      for (const userId of [outsider.id, UNKNOWN_ID, 'nope']) {
        expectError(
          await req('POST', membersUrl(org, a), token, { user_id: userId, role: 'member' }),
          404,
          'not_found',
        );
        expectError(await req('POST', membersUrl(org, a), token, { user_id: userId, role: 'boss' }), 404, 'not_found');
      }
    }
    expect(await count('team_memberships WHERE team_id = $1', [a.id])).toBe(0);
  });

  it('team invite: 401 and the team 404 first; a known user the caller may not add → 403; a wrong-typed user_id → 400 for a manager, 403 otherwise', async () => {
    const org = await newOrg();
    const a = await team(org, 'A');
    const staff = await org.staff();
    const target = await org.staff();
    const outsider = await person();
    expectError(
      await req('POST', membersUrl(org, a), undefined, { user_id: outsider.id, role: 'member' }),
      401,
      'unauthenticated',
    );
    expectError(
      await req('POST', membersUrl(org, { ...a, id: UNKNOWN_ID }), staff.token, {
        user_id: outsider.id,
        role: 'member',
      }),
      404,
      'not_found',
    );
    expectError(
      await req('POST', membersUrl(org, a), staff.token, { user_id: target.id, role: 'member' }),
      403,
      'forbidden',
    );
    expectError(
      await req('POST', membersUrl(org, a), staff.token, { user_id: target.id, role: 'boss' }),
      403,
      'forbidden',
    );
    for (const userId of [5, null, ['x']]) {
      expectError(
        await req('POST', membersUrl(org, a), org.owner.token, { user_id: userId, role: 'member' }),
        400,
        'validation_error',
      );
      expectError(
        await req('POST', membersUrl(org, a), staff.token, { user_id: userId, role: 'member' }),
        403,
        'forbidden',
      );
    }
    expectError(
      await req('POST', membersUrl(org, a), org.owner.token, { user_id: target.id, role: 'boss' }),
      400,
      'validation_error',
    );
    expect(await count('team_memberships WHERE team_id = $1', [a.id])).toBe(0);
  });
});

describe('PATCH /api/orgs/{orgId}/teams/{teamId}: parent resolved before the owner check (D-083)', () => {
  const teamRows = async (orgId: string) =>
    (await pool.query('SELECT id, name, parent_team_id FROM teams WHERE org_id = $1 ORDER BY id', [orgId])).rows;

  it('staff: unknown or cross-org parent → 404, valid parent → 403; nothing changes', async () => {
    const org = await newOrg();
    const a = await team(org, 'A');
    const b = await team(org, 'B');
    const foreign = await team(await newOrg(), 'Elsewhere');
    const staff = await org.staff();
    const before = await teamRows(org.orgId);
    for (const parent of [UNKNOWN_ID, 'not-a-uuid', foreign.id]) {
      expectError(
        await req('PATCH', `${org.base}/teams/${a.id}`, staff.token, { parent_team_id: parent }),
        404,
        'not_found',
      );
      // Also ahead of an unrelated invalid field.
      expectError(
        await req('PATCH', `${org.base}/teams/${a.id}`, staff.token, { parent_team_id: parent, name: '' }),
        404,
        'not_found',
      );
    }
    expectError(
      await req('PATCH', `${org.base}/teams/${a.id}`, staff.token, { parent_team_id: b.id }),
      403,
      'forbidden',
    );
    expectError(
      await req('PATCH', `${org.base}/teams/${a.id}`, staff.token, { parent_team_id: b.id, name: '' }),
      403,
      'forbidden',
    );
    expect(await teamRows(org.orgId)).toEqual(before);
  });

  it('401 and the target-team 404 still come first; a wrong-typed parent is 400 for an owner, 403 for staff', async () => {
    const org = await newOrg();
    const a = await team(org, 'A');
    const staff = await org.staff();
    const before = await teamRows(org.orgId);
    expectError(
      await req('PATCH', `${org.base}/teams/${a.id}`, undefined, { parent_team_id: UNKNOWN_ID }),
      401,
      'unauthenticated',
    );
    expectError(
      await req('PATCH', `${org.base}/teams/${UNKNOWN_ID}`, staff.token, { parent_team_id: a.id }),
      404,
      'not_found',
    );
    for (const parent of [5, ['x'], { id: a.id }]) {
      expectError(
        await req('PATCH', `${org.base}/teams/${a.id}`, org.owner.token, { parent_team_id: parent }),
        400,
        'validation_error',
      );
      expectError(
        await req('PATCH', `${org.base}/teams/${a.id}`, staff.token, { parent_team_id: parent }),
        403,
        'forbidden',
      );
    }
    expectError(
      await req('PATCH', `${org.base}/teams/${a.id}`, staff.token, { parent_team_id: null }),
      403,
      'forbidden',
    );
    expect(await teamRows(org.orgId)).toEqual(before);
  });
});

describe('team moves vs event writes that depend on the hierarchy (L2c, D-064)', () => {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  async function waitForLockWaiters(n: number) {
    for (let i = 0; i < 500; i++) {
      const { rows } = await pool.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
      );
      if (rows[0]!.n >= n) return;
      await sleep(10);
    }
    throw new Error(`timed out waiting for ${n} lock waiter(s)`);
  }
  async function holdRow(sql: string, id: string) {
    const client = await pool.connect();
    await client.query('BEGIN');
    await client.query(sql, [id]);
    return async () => {
      try {
        await client.query('COMMIT');
      } finally {
        client.release();
      }
    };
  }

  /** Toronto > Music with a lead of Toronto, an Ottawa root, and a Music event with a ticket type. */
  async function setup() {
    const { org, tor, music, ev } = await toronto();
    const ott = await team(org, 'Ottawa');
    const lead = await org.staff('Toronto lead');
    await join(org, tor, lead, 'lead');
    const tt = await req('POST', `${org.base}/events/${ev.music.id}/ticket-types`, org.owner.token, {
      name: 'GA',
      price_cents: 1000,
      quantity: 10,
    });
    expect(tt.statusCode).toBe(201);
    const moveOut = () => req('PATCH', `${org.base}/teams/${music.id}`, org.owner.token, { parent_team_id: ott.id });
    return { org, lead, music, ev, ttId: tt.json().ticket_type.id as string, moveOut };
  }

  it('move takes effect first: the overlapping write gets 404 and the event is unchanged', async () => {
    const before = transactionRetryCount();
    const { org, lead, ev, moveOut } = await setup();
    const row = async () => (await pool.query('SELECT * FROM events WHERE id = $1', [ev.music.id])).rows[0];
    const original = await row();
    // The lead's write passes the route's access check, then queues on the event lock.
    const release = await holdRow('SELECT 1 FROM events WHERE id = $1 FOR UPDATE', ev.music.id);
    const write = req('PATCH', `${org.base}/events/${ev.music.id}`, lead.token, { title: 'Written by the lead' });
    await waitForLockWaiters(1);
    const move = await moveOut(); // Music leaves Toronto's subtree; nothing blocks it
    expect(move.statusCode, move.body).toBe(200);
    await release();
    expectError(await write, 404, 'not_found');
    expect(await row()).toEqual(original);
    expect(transactionRetryCount()).toBe(before);
  });

  it('write takes effect first: the move waits for it, then follows; another org stays responsive', async () => {
    const before = transactionRetryCount();
    const { org, lead, ev, ttId, moveOut } = await setup();
    // The lead's ticket-type write passes its access check (and holds the team path FOR SHARE), then waits at L3.
    const release = await holdRow('SELECT 1 FROM ticket_types WHERE id = $1 FOR UPDATE', ttId);
    const write = req('PATCH', `${org.base}/events/${ev.music.id}/ticket-types/${ttId}`, lead.token, { quantity: 7 });
    await waitForLockWaiters(1);
    let moved = false;
    const move = moveOut().then((r) => {
      moved = true;
      return r;
    });
    await waitForLockWaiters(2); // the move is blocked by the write's path lock
    // Writes in another org (a staff member in a team: same lock path) don't queue behind any of this.
    const other = await toronto();
    const m = await other.org.staff();
    await join(other.org, other.music, m);
    const t0 = Date.now();
    const elsewhere = await req('PATCH', `${other.org.base}/events/${other.ev.music.id}`, m.token, { title: 'Busy?' });
    expect(elsewhere.statusCode, elsewhere.body).toBe(200);
    expect(Date.now() - t0).toBeLessThan(2_000);
    expect(moved).toBe(false);
    await release();
    const w = await write;
    expect(w.statusCode, w.body).toBe(200);
    expect(w.json().ticket_type.quantity).toBe(7);
    expect((await move).statusCode).toBe(200);
    // After the move the lead no longer covers the event.
    expectError(await req('GET', `${org.base}/events/${ev.music.id}`, lead.token), 404, 'not_found');
    expect(transactionRetryCount()).toBe(before);
  });

  it('repeated races between moves and lead writes never deadlock and never write after losing coverage', async () => {
    const before = transactionRetryCount();
    for (let i = 0; i < 10; i++) {
      const { org, lead, ev, moveOut } = await setup();
      const [w, mv] = await Promise.all([
        req('PATCH', `${org.base}/events/${ev.music.id}`, lead.token, { title: `Race ${i}` }),
        moveOut(),
      ]);
      expect(mv.statusCode).toBe(200);
      const title = (await pool.query('SELECT title FROM events WHERE id = $1', [ev.music.id])).rows[0].title;
      if (w.statusCode === 200) expect(title).toBe(`Race ${i}`);
      else {
        expectError(w, 404, 'not_found');
        expect(title).toBe('Music');
      }
    }
    expect(transactionRetryCount()).toBe(before);
  });
});
