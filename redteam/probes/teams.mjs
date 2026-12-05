// Addendum A: Teams (CR-1). Citations are lines of Addendum_A_Teams.md.
import {
  addMember,
  buyPaid,
  createEvent,
  createOrg,
  createTicketType,
  del,
  expectEq,
  expectStatus,
  expectTrue,
  get,
  key,
  patch,
  post,
  publish,
  register,
  uuid,
} from '../lib.mjs';

export async function teamProbes(fx) {
  const { ownerB, attendee, receiver, secrets } = fx;
  const A = 'Addendum_A_Teams.md';
  const owner = await register('towner');
  const staffNoTeam = await register('tstaff0');
  const musicMember = await register('tmusic');
  const musicLead = await register('tmlead');
  const sportsLead = await register('tslead');
  const buyer = await register('tbuyer');
  const org = await createOrg(owner.token);
  for (const u of [staffNoTeam, musicMember, musicLead, sportsLead])
    await addMember(owner.token, org.id, u.email, 'staff');
  const orgBId = (await createOrg(ownerB.token)).id;
  const tp = `/api/orgs/${org.id}/teams`;

  const root = await post(tp, { name: 'Toronto' }, { token: owner.token });
  expectStatus(root, 201, undefined, 'owner creates root team', `${A}:11,41`);
  expectEq(Object.keys(root.json || {}), ['team'], 'team body {team}', `${A}:11`);
  expectTrue(
    root.json?.team?.id && root.json.team.name === 'Toronto' && root.json.team.parent_team_id === null,
    'team has id, name, parent_team_id null',
    'ok',
    `${A}:12`,
    root.json?.team,
  );
  const toronto = root.json.team;
  expectStatus(
    await post(tp, { name: 'Rogue' }, { token: staffNoTeam.token }),
    403,
    'forbidden',
    'staff creates root team',
    `${A}:41,46`,
  );
  expectStatus(
    await post(tp, { name: 'X' }, { token: attendee.token }),
    404,
    'not_found',
    'non-member creates team',
    'SPEC.md:119',
  );
  expectStatus(
    await post(tp, { name: 'X' }, { token: ownerB.token }),
    404,
    'not_found',
    'cross-tenant team create',
    'SPEC.md:67',
  );
  expectStatus(
    await post(tp, { name: 'X', parent_team_id: uuid() }, { token: owner.token }),
    404,
    'not_found',
    'unknown parent team',
    `${A}:46,50`,
  );
  const music = (await post(tp, { name: 'Music', parent_team_id: toronto.id }, { token: owner.token })).json.team;
  const sports = (await post(tp, { name: 'Sports', parent_team_id: toronto.id }, { token: owner.token })).json.team;
  expectEq(music.parent_team_id, toronto.id, 'child team has parent_team_id', `${A}:12`);
  const bTeam = (await post(`/api/orgs/${orgBId}/teams`, { name: 'B root' }, { token: ownerB.token })).json.team;
  expectStatus(
    await post(tp, { name: 'X', parent_team_id: bTeam.id }, { token: owner.token }),
    404,
    'not_found',
    'parent team of another org',
    `${A}:46`,
  );
  expectStatus(
    await get(`${tp}/${bTeam.id}/members`, { token: owner.token }),
    404,
    'not_found',
    "other org's team via own org id",
    `${A}:46`,
  );
  expectStatus(
    await get(`/api/orgs/${orgBId}/teams/${toronto.id}/members`, { token: ownerB.token }),
    404,
    'not_found',
    'own team id via other org id',
    `${A}:46`,
  );
  const list = await get(tp, { token: staffNoTeam.token });
  expectEq(
    { s: list.status, n: list.json?.items?.length, names: list.json?.items?.map((t) => t.name) },
    { s: 200, n: 3, names: ['Toronto', 'Music', 'Sports'] },
    'any member lists teams, oldest first',
    `${A}:12`,
  );
  expectStatus(await get(tp, { token: attendee.token }), 404, 'not_found', 'non-member lists teams', 'SPEC.md:119');

  // Depth and cycles.
  let parent = music.id;
  const chain = [toronto.id, music.id];
  for (let lvl = 3; lvl <= 5; lvl++) {
    const r = await post(tp, { name: `L${lvl}`, parent_team_id: parent }, { token: owner.token });
    expectStatus(r, 201, undefined, `team at level ${lvl}`, `${A}:65`);
    parent = r.json?.team?.id;
    chain.push(parent);
  }
  expectStatus(
    await post(tp, { name: 'L6', parent_team_id: parent }, { token: owner.token }),
    400,
    'team_too_deep',
    'team at level 6',
    `${A}:65`,
  );
  expectStatus(
    await patch(`${tp}/${toronto.id}`, { parent_team_id: parent }, { token: owner.token }),
    400,
    'team_cycle',
    'parent = own descendant',
    `${A}:66`,
  );
  expectStatus(
    await patch(`${tp}/${toronto.id}`, { parent_team_id: toronto.id }, { token: owner.token }),
    400,
    'team_cycle',
    'parent = itself',
    `${A}:66`,
  );
  const other = (await post(tp, { name: 'Other', parent_team_id: toronto.id }, { token: owner.token })).json.team;
  expectStatus(
    await patch(`${tp}/${music.id}`, { parent_team_id: other.id }, { token: owner.token }),
    400,
    'team_too_deep',
    'moving a subtree so its deepest team would be level 6',
    `${A}:65`,
  );
  expectStatus(
    await patch(`${tp}/${music.id}`, { name: 'Music!' }, { token: staffNoTeam.token }),
    403,
    'forbidden',
    'staff renames team',
    `${A}:13,46`,
  );
  expectStatus(
    await patch(`${tp}/${music.id}`, { name: 'Music!' }, { token: ownerB.token }),
    404,
    'not_found',
    'cross-tenant team PATCH',
    `${A}:46`,
  );
  expectEq(
    (await patch(`${tp}/${music.id}`, { name: 'Music' }, { token: owner.token })).json?.team?.name,
    'Music',
    'owner renames team',
    `${A}:13`,
  );
  expectStatus(
    await del(`${tp}/${toronto.id}`, { token: owner.token }),
    409,
    'team_not_empty',
    'delete team with children',
    `${A}:67`,
  );
  const empty = (await post(tp, { name: 'Empty' }, { token: owner.token })).json.team;
  expectStatus(
    await del(`${tp}/${empty.id}`, { token: staffNoTeam.token }),
    403,
    'forbidden',
    'staff deletes team',
    `${A}:14,46`,
  );
  expectStatus(
    await del(`${tp}/${empty.id}`, { token: owner.token }),
    204,
    undefined,
    'owner deletes empty team',
    `${A}:14`,
  );
  expectStatus(await del(`${tp}/${empty.id}`, { token: owner.token }), 404, 'not_found', 'delete twice', 'SPEC.md:62');

  // Members.
  const mp = (teamId) => `${tp}/${teamId}/members`;
  expectStatus(
    await post(mp(music.id), { user_id: attendee.user.id, role: 'member' }, { token: owner.token }),
    404,
    'not_found',
    'add a non-org-member to a team',
    `${A}:29`,
  );
  expectStatus(
    await post(mp(music.id), { user_id: musicMember.user.id, role: 'boss' }, { token: owner.token }),
    400,
    'validation_error',
    'invalid team role',
    `${A}:16`,
  );
  expectStatus(
    await post(mp(music.id), { user_id: musicMember.user.id, role: 'member' }, { token: staffNoTeam.token }),
    403,
    'forbidden',
    'staff adds team member',
    `${A}:46`,
  );
  const add = await post(mp(music.id), { user_id: musicMember.user.id, role: 'member' }, { token: owner.token });
  expectStatus(add, 201, undefined, 'owner adds team member', `${A}:16,42`);
  expectEq(
    { keys: Object.keys(add.json || {}).sort(), role: add.json?.role, team: add.json?.team_id },
    { keys: ['role', 'team_id', 'user'], role: 'member', team: music.id },
    'add body {team_id, user, role}',
    `${A}:16`,
  );
  expectStatus(
    await post(mp(music.id), { user_id: musicMember.user.id, role: 'lead' }, { token: owner.token }),
    409,
    'already_member',
    'add existing team member with another role',
    `${A}:43`,
  );
  await post(mp(music.id), { user_id: musicLead.user.id, role: 'lead' }, { token: owner.token });
  await post(mp(sports.id), { user_id: sportsLead.user.id, role: 'lead' }, { token: owner.token });
  const members = await get(mp(music.id), { token: staffNoTeam.token });
  expectEq(
    { s: members.status, roles: members.json?.items?.map((m) => m.role) },
    { s: 200, roles: ['member', 'lead'] },
    'team members list {user, role} in join order',
    `${A}:15`,
  );
  expectStatus(
    await del(`${mp(music.id)}/${sportsLead.user.id}`, { token: owner.token }),
    404,
    'not_found',
    'remove someone not in the team',
    `${A}:43`,
  );
  expectStatus(
    await del(`${mp(music.id)}/${musicMember.user.id}`, { token: sportsLead.token }),
    403,
    'forbidden',
    'lead of a sibling team removes a member',
    `${A}:42,46`,
  );
  expectStatus(
    await del(`${mp(music.id)}/${musicMember.user.id}`, { token: musicLead.token }),
    403,
    'forbidden',
    'lead removes a user from their last team',
    `${A}:42`,
  );
  expectStatus(
    await del(`${mp(music.id)}/${musicLead.user.id}`, { token: musicLead.token }),
    403,
    'forbidden',
    'lead removes themselves from their last team',
    `${A}:42`,
  );
  expectStatus(
    await post(mp(music.id), { user_id: staffNoTeam.user.id, role: 'member' }, { token: musicLead.token }),
    403,
    'forbidden',
    'lead adds a user to their first team',
    `${A}:42`,
  );
  const child = (await post(tp, { name: 'Jazz', parent_team_id: music.id }, { token: musicLead.token })).json?.team;
  expectTrue(
    child?.parent_team_id === music.id,
    'lead creates a child team under their team',
    'created',
    `${A}:41`,
    child,
  );
  expectStatus(
    await post(tp, { name: 'Hockey', parent_team_id: sports.id }, { token: musicLead.token }),
    403,
    'forbidden',
    'lead creates a child under a sibling team',
    `${A}:41,46`,
  );
  expectStatus(
    await post(mp(child.id), { user_id: musicMember.user.id, role: 'lead' }, { token: musicLead.token }),
    201,
    undefined,
    'lead adds a subtree user to a child team',
    `${A}:42`,
  );
  expectStatus(
    await post(mp(child.id), { user_id: sportsLead.user.id, role: 'member' }, { token: musicLead.token }),
    403,
    'forbidden',
    'lead adds a user from outside their subtree',
    `${A}:42`,
  );
  expectStatus(
    await del(`${mp(child.id)}/${musicMember.user.id}`, { token: musicLead.token }),
    204,
    undefined,
    'lead removes a user who keeps another team',
    `${A}:42`,
  );

  // Events and visibility.
  const ep = `/api/orgs/${org.id}/events`;
  const e0 = await createEvent(owner.token, org.id, { title: 'No team' });
  const eTor = await createEvent(owner.token, org.id, { title: 'Toronto', team_id: toronto.id });
  const eMusic = await createEvent(owner.token, org.id, { title: 'Music', team_id: music.id });
  const eSports = await createEvent(owner.token, org.id, { title: 'Sports', team_id: sports.id });
  expectEq(eMusic.team_id, music.id, 'event carries team_id', `${A}:19`);
  expectStatus(
    await post(
      ep,
      {
        title: 'X',
        timezone: 'UTC',
        starts_at_local: '2027-06-01T10:00',
        ends_at_local: '2027-06-01T12:00',
        team_id: bTeam.id,
      },
      { token: owner.token },
    ),
    404,
    'not_found',
    'team_id of another org',
    `${A}:50`,
  );
  expectStatus(
    await post(
      ep,
      {
        title: 'X',
        timezone: 'UTC',
        starts_at_local: '2027-06-01T10:00',
        ends_at_local: '2027-06-01T12:00',
        team_id: uuid(),
      },
      { token: owner.token },
    ),
    404,
    'not_found',
    'unknown team_id',
    `${A}:50`,
  );
  expectStatus(
    await post(
      ep,
      {
        title: 'X',
        timezone: 'UTC',
        starts_at_local: '2027-06-01T10:00',
        ends_at_local: '2027-06-01T12:00',
        team_id: sports.id,
      },
      { token: musicMember.token },
    ),
    403,
    'forbidden',
    "team staff creates event in a team they don't cover",
    `${A}:51`,
  );
  expectStatus(
    await post(
      ep,
      {
        title: 'X',
        timezone: 'UTC',
        starts_at_local: '2027-06-01T10:00',
        ends_at_local: '2027-06-01T12:00',
        team_id: music.id,
      },
      { token: musicMember.token },
    ),
    201,
    undefined,
    'team staff creates event in their team',
    `${A}:51`,
  );
  expectStatus(
    await post(
      ep,
      {
        title: 'X',
        timezone: 'UTC',
        starts_at_local: '2027-06-01T10:00',
        ends_at_local: '2027-06-01T12:00',
        team_id: sports.id,
      },
      { token: staffNoTeam.token },
    ),
    201,
    undefined,
    'staff in no team sets any team',
    `${A}:51`,
  );
  for (const [who, ev, status, label] of [
    [musicMember, e0, 200, 'Music member sees no-team event'],
    [musicMember, eMusic, 200, 'Music member sees Music event'],
    [musicMember, eTor, 404, 'Music member cannot see parent (Toronto) event'],
    [musicMember, eSports, 404, 'Music member cannot see sibling (Sports) event'],
    [musicLead, eSports, 404, 'Music lead cannot see Sports event'],
    [staffNoTeam, eSports, 200, 'staff in no team sees every event'],
    [owner, eSports, 200, 'owner sees every event'],
  ]) {
    expectStatus(
      await get(`${ep}/${ev.id}`, { token: who.token }),
      status,
      status === 404 ? 'not_found' : undefined,
      label,
      `${A}:31-36`,
    );
  }
  const visible = (await get(`${ep}?limit=100`, { token: musicMember.token })).json?.items?.map((e) => e.id) || [];
  expectTrue(
    visible.includes(e0.id) &&
      visible.includes(eMusic.id) &&
      !visible.includes(eTor.id) &&
      !visible.includes(eSports.id),
    'event list filtered for team staff',
    'no-team + Music only',
    `${A}:36`,
    visible.length,
  );
  expectStatus(
    await patch(`${ep}/${eSports.id}`, { title: 'x' }, { token: musicMember.token }),
    404,
    'not_found',
    "team staff edits an event they can't see",
    `${A}:36`,
  );
  expectStatus(
    await post(
      `${ep}/${eSports.id}/ticket-types`,
      { name: 'x', price_cents: 1, quantity: 1 },
      { token: musicMember.token },
    ),
    404,
    'not_found',
    'ticket type on invisible event',
    `${A}:36`,
  );
  expectStatus(
    await get(`${ep}/${eSports.id}/attendees`, { token: musicMember.token }),
    404,
    'not_found',
    'attendees of invisible event',
    `${A}:36`,
  );
  expectStatus(
    await get(`${ep}/${eSports.id}/attendees.csv`, { token: musicMember.token }),
    404,
    'not_found',
    'CSV of invisible event',
    `${A}:36`,
  );
  expectStatus(
    await post(`${ep}/${eSports.id}/check-in`, { code: 'x' }, { token: musicMember.token }),
    404,
    'not_found',
    'check-in on invisible event',
    `${A}:36`,
  );
  expectStatus(
    await post(`${ep}/${eSports.id}/cancel`, undefined, { token: musicMember.token }),
    404,
    'not_found',
    'cancel invisible event (404 before 403)',
    `${A}:36`,
  );
  expectStatus(
    await post(`${ep}/${eMusic.id}/cancel`, undefined, { token: musicMember.token }),
    403,
    'forbidden',
    'team staff cancels a visible event',
    'SPEC.md:111',
  );
  // Moving events between teams.
  expectStatus(
    await patch(`${ep}/${eMusic.id}`, { team_id: sports.id }, { token: musicMember.token }),
    403,
    'forbidden',
    'member moves an event to another team',
    `${A}:52-54`,
  );
  expectStatus(
    await patch(`${ep}/${eMusic.id}`, { team_id: sports.id }, { token: musicLead.token }),
    403,
    'forbidden',
    "lead moves event to a team they don't lead",
    `${A}:54`,
  );
  expectStatus(
    await patch(`${ep}/${eMusic.id}`, { team_id: null }, { token: musicLead.token }),
    403,
    'forbidden',
    'lead moves event to no team',
    `${A}:54`,
  );
  expectEq(
    (await patch(`${ep}/${eMusic.id}`, { team_id: child.id }, { token: musicLead.token })).json?.event?.team_id,
    child.id,
    'lead moves event within their subtree',
    `${A}:54`,
  );
  expectEq(
    (await patch(`${ep}/${eMusic.id}`, { team_id: music.id }, { token: owner.token })).json?.event?.team_id,
    music.id,
    'owner moves event anywhere',
    `${A}:53`,
  );
  expectStatus(
    await del(`${tp}/${music.id}`, { token: owner.token }),
    409,
    'team_not_empty',
    'delete team with events',
    `${A}:67`,
  );

  // Leads: refunds, ledger, webhooks; orders filtered.
  const ttM = await createTicketType(owner.token, org.id, eMusic.id, { price_cents: 800, quantity: 10 });
  const ttS = await createTicketType(owner.token, org.id, eSports.id, { price_cents: 900, quantity: 10 });
  await publish(owner.token, org.id, eMusic.id);
  await publish(owner.token, org.id, eSports.id);
  const pm = await buyPaid(buyer, eMusic.id, ttM.id, 2);
  const ps = await buyPaid(buyer, eSports.id, ttS.id, 1);
  secrets.push(...pm.tickets.map((t) => t.code), ...ps.tickets.map((t) => t.code));
  expectStatus(
    await get(`/api/orders/${ps.order.id}`, { token: musicMember.token }),
    404,
    'not_found',
    'team staff reads order of invisible event',
    `${A}:36`,
  );
  expectStatus(
    await get(`/api/orders/${pm.order.id}`, { token: musicMember.token }),
    200,
    undefined,
    'team staff reads order of covered event',
    `${A}:36`,
  );
  const orders =
    (await get(`/api/orgs/${org.id}/orders?limit=100`, { token: musicMember.token })).json?.items?.map((o) => o.id) ||
    [];
  expectTrue(
    orders.includes(pm.order.id) && !orders.includes(ps.order.id),
    'org order list filtered for team staff',
    'Music order only',
    `${A}:36`,
    orders.length,
  );
  expectStatus(
    await get(`/api/orders/${ps.order.id}`, { token: buyer.token }),
    200,
    undefined,
    'buyer reads own order regardless of teams',
    `${A}:37`,
  );
  const rp = (o) => `/api/orgs/${org.id}/orders/${o.id}/refunds`;
  expectStatus(
    await post(rp(pm.order), { ticket_ids: [pm.tickets[0].id] }, { token: musicMember.token, key: key() }),
    403,
    'forbidden',
    'team member refunds',
    `${A}:33`,
  );
  expectStatus(
    await post(rp(ps.order), { ticket_ids: [ps.tickets[0].id] }, { token: musicLead.token, key: key() }),
    404,
    'not_found',
    "lead refunds an order they can't see",
    `${A}:36,58`,
  );
  expectStatus(
    await post(rp(pm.order), { ticket_ids: [pm.tickets[0].id] }, { token: sportsLead.token, key: key() }),
    404,
    'not_found',
    'Sports lead refunds a Music order',
    `${A}:35,58`,
  );
  const lr = await post(rp(pm.order), { ticket_ids: [pm.tickets[0].id] }, { token: musicLead.token, key: key() });
  expectStatus(lr, 201, undefined, 'lead refunds an order of an event they lead', `${A}:58`);
  const ledLead = await get(`/api/orgs/${org.id}/ledger`, { token: musicLead.token });
  expectStatus(ledLead, 200, undefined, 'lead views ledger', `${A}:59`);
  expectEq(
    ledLead.json?.summary,
    { gross_cents: 1600, refunded_cents: 800, net_cents: 800 },
    'lead ledger summary covers only events they lead',
    `${A}:59`,
  );
  expectTrue(
    ledLead.json?.items?.every((e) => e.order_id === pm.order.id),
    'lead ledger items only for led events',
    'Music order only',
    `${A}:59`,
    ledLead.json?.items?.map((e) => e.order_id),
  );
  expectStatus(
    await get(`/api/orgs/${org.id}/ledger`, { token: musicMember.token }),
    403,
    'forbidden',
    'team member views ledger',
    `${A}:33`,
  );
  expectEq(
    (await get(`/api/orgs/${org.id}/ledger`, { token: owner.token })).json?.summary,
    { gross_cents: 2500, refunded_cents: 800, net_cents: 1700 },
    'owner ledger covers the whole org',
    'SPEC.md:263',
  );
  const wp = `/api/orgs/${org.id}/webhooks`;
  expectStatus(
    await post(wp, { url: 'https://1.1.1.1/x', events: ['order.paid'] }, { token: musicMember.token }),
    403,
    'forbidden',
    'team member creates webhook',
    'SPEC.md:114',
  );
  const lw = await post(wp, { url: 'https://1.1.1.1/lead', events: ['order.paid'] }, { token: musicLead.token });
  expectStatus(lw, 201, undefined, 'lead creates webhook', `${A}:60`);
  const ow = await post(wp, { url: 'https://1.1.1.1/owner', events: ['order.paid'] }, { token: owner.token });
  const leadList = (await get(wp, { token: musicLead.token })).json?.items?.map((w) => w.id) || [];
  expectEq(leadList, [lw.json?.webhook?.id], 'lead lists only their own webhooks', `${A}:60`);
  expectTrue(
    (await get(wp, { token: owner.token })).json?.items?.length >= 2,
    'owner lists all webhooks',
    '≥ 2',
    `${A}:60`,
    'ok',
  );
  expectStatus(
    await del(`${wp}/${ow.json.webhook.id}`, { token: musicLead.token }),
    404,
    'not_found',
    "lead deletes owner's webhook",
    `${A}:60`,
  );
  expectStatus(
    await del(`${wp}/${lw.json.webhook.id}`, { token: sportsLead.token }),
    404,
    'not_found',
    "another lead deletes a lead's webhook",
    `${A}:60`,
  );
  expectStatus(
    await del(`${wp}/${lw.json.webhook.id}`, { token: musicLead.token }),
    204,
    undefined,
    'lead deletes own webhook',
    `${A}:60`,
  );
  if (receiver) {
    const tag = org.id.slice(0, 8);
    const leadHook = await post(
      wp,
      { url: receiver.url(`/lead/${tag}`), events: ['order.paid'] },
      { token: musicLead.token },
    );
    const sportsHook = await post(
      wp,
      { url: receiver.url(`/sportslead/${tag}`), events: ['order.paid'] },
      { token: sportsLead.token },
    );
    const ownerHook = await post(
      wp,
      { url: receiver.url(`/ownerhook/${tag}`), events: ['order.paid'] },
      { token: owner.token },
    );
    void leadHook;
    void sportsHook;
    void ownerHook;
    await buyPaid(buyer, eMusic.id, ttM.id, 1);
    await receiver.waitFor((h) => h.some((x) => x.path === `/ownerhook/${tag}`), 8000);
    await receiver.waitFor((h) => h.some((x) => x.path === `/lead/${tag}`), 3000);
    expectEq(
      {
        lead: receiver.hitsFor(`/lead/${tag}`).length,
        sports: receiver.hitsFor(`/sportslead/${tag}`).length,
        owner: receiver.hitsFor(`/ownerhook/${tag}`).length,
      },
      { lead: 1, sports: 0, owner: 1 },
      'lead webhook receives only events they lead; owner receives all',
      `${A}:60`,
    );
  }
  // Removing from org removes from teams; last-team removal restores full access.
  expectStatus(
    await del(`${mp(music.id)}/${musicMember.user.id}`, { token: owner.token }),
    204,
    undefined,
    'owner removes a user from their last team',
    `${A}:42`,
  );
  expectStatus(
    await get(`${ep}/${eSports.id}`, { token: musicMember.token }),
    200,
    undefined,
    'staff who left their last team sees every event again',
    `${A}:45`,
  );
  await del(`/api/orgs/${org.id}/members/${musicLead.user.id}`, { token: owner.token });
  expectTrue(
    !(await get(mp(music.id), { token: owner.token })).json?.items?.some((m) => m.user.id === musicLead.user.id),
    'removing a user from the org removes them from teams',
    'gone',
    `${A}:44`,
    'ok',
  );
  fx.teams = { org, owner, music, sports, eMusic, eSports };
}
