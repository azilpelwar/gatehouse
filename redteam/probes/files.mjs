// Check-in and attendees (SPEC:280–295), CSV import/export (SPEC:297–308), cover images (SPEC:310–315).
import {
  addMember,
  buyPaid,
  createEvent,
  createOrg,
  createTicketType,
  csv,
  expectEq,
  expectStatus,
  expectTrue,
  get,
  info,
  key,
  multipart,
  parseCsv,
  post,
  publishedEvent,
  register,
  req,
  upload,
  validJpeg,
  validPng,
  PNG_SIGNATURE,
  uuid,
} from '../lib.mjs';

export async function checkinProbes(fx) {
  const { ownerA, staffA, ownerB, attendee, secrets } = fx;
  const buyer = await register('cibuyer');
  const { org, event, tt } = await publishedEvent(ownerA, { price_cents: 100, quantity: 50 });
  const { event: otherEvent } = await publishedEvent(ownerA, { price_cents: 100, quantity: 50 });
  const paid = await buyPaid(buyer, event.id, tt.id, 3);
  const [t1, t2, t3] = paid.tickets;
  secrets.push(...paid.tickets.map((t) => t.code));
  const ci = `/api/orgs/${org.id}/events/${event.id}/check-in`;

  expectStatus(await post(ci, { code: t1.code }), 401, 'unauthenticated', 'check-in without token', 'SPEC.md:59');
  expectStatus(
    await post(ci, { code: t1.code }, { token: attendee.token }),
    404,
    'not_found',
    'non-member checks in',
    'SPEC.md:112,119',
  );
  expectStatus(
    await post(ci, { code: t1.code }, { token: buyer.token }),
    404,
    'not_found',
    'buyer checks in their own ticket via org route',
    'SPEC.md:119',
  );
  expectStatus(
    await post(ci, { code: t1.code }, { token: ownerB.token }),
    404,
    'not_found',
    'cross-tenant check-in',
    'SPEC.md:67',
  );
  expectStatus(
    await post(`/api/orgs/${org.id}/events/${otherEvent.id}/check-in`, { code: t1.code }, { token: staffA.token }),
    404,
    'not_found',
    'code of a ticket for a different event',
    'SPEC.md:291',
  );
  expectStatus(
    await post(ci, { code: 'no-such-code-' + t1.code }, { token: staffA.token }),
    404,
    'not_found',
    'unknown code',
    'SPEC.md:291',
  );
  expectStatus(
    await post(ci, { code: t1.code.slice(0, -1) }, { token: staffA.token }),
    404,
    'not_found',
    'truncated code',
    'SPEC.md:291',
  );
  expectStatus(
    await post(ci, { code: `${t1.code}' OR 1=1 --` }, { token: staffA.token }),
    404,
    'not_found',
    'injection in code',
    'SPEC.md:291,350',
  );
  expectStatus(
    await post(ci, { code: 123 }, { token: staffA.token }),
    400,
    'validation_error',
    'code not a string',
    'SPEC.md:58',
  );
  expectStatus(await post(ci, {}, { token: staffA.token }), 400, 'validation_error', 'missing code', 'SPEC.md:58');
  const ok = await post(ci, { code: t1.code }, { token: staffA.token });
  expectStatus(ok, 200, undefined, 'staff checks in a valid ticket', 'SPEC.md:280');
  expectEq(
    {
      keys: Object.keys(ok.json || {}),
      st: ok.json?.ticket?.status,
      at: /Z$/.test(ok.json?.ticket?.checked_in_at || ''),
    },
    { keys: ['ticket'], st: 'checked_in', at: true },
    'check-in body {ticket} checked_in with checked_in_at',
    'SPEC.md:280,289',
  );
  expectStatus(
    await post(ci, { code: t1.code }, { token: ownerA.token }),
    409,
    'already_checked_in',
    'second check-in',
    'SPEC.md:290',
  );
  // Concurrent scans of one code.
  const scans = await Promise.all(
    Array.from({ length: 20 }, () => post(ci, { code: t2.code }, { token: staffA.token })),
  );
  expectEq(
    {
      ok: scans.filter((r) => r.status === 200).length,
      dup: scans.filter((r) => r.status === 409 && r.json?.error?.code === 'already_checked_in').length,
    },
    { ok: 1, dup: 19 },
    '20 parallel scans of one code: exactly one 200',
    'SPEC.md:290',
  );
  // Void ticket.
  await post(
    `/api/orgs/${org.id}/orders/${paid.order.id}/refunds`,
    { ticket_ids: [t3.id] },
    { token: ownerA.token, key: key() },
  );
  expectStatus(
    await post(ci, { code: t3.code }, { token: staffA.token }),
    409,
    'ticket_void',
    'check in a void ticket',
    'SPEC.md:291',
  );

  // Attendees.
  const att = `/api/orgs/${org.id}/events/${event.id}/attendees`;
  expectStatus(
    await get(att, { token: attendee.token }),
    404,
    'not_found',
    'non-member lists attendees',
    'SPEC.md:112,119',
  );
  expectStatus(await get(att, { token: ownerB.token }), 404, 'not_found', 'cross-tenant attendees', 'SPEC.md:67');
  const list = await get(att, { token: staffA.token });
  expectStatus(list, 200, undefined, 'attendee list', 'SPEC.md:281');
  const items = list.json?.items || [];
  expectTrue(
    items.length === 3 && items.every((t) => t.holder_email && t.status),
    'attendee items carry holder and status',
    '3 tickets with holder_email + status',
    'SPEC.md:281',
    items.map((t) => t.status),
  );
  expectEq(
    items.map((t) => t.status).sort(),
    ['checked_in', 'checked_in', 'void'],
    'attendee statuses reflect check-in and refund',
    'SPEC.md:281',
  );
  info('attendee list exposes ticket codes?', items.some((t) => t.code) ? 'yes' : 'no');
  const q1 = await get(`${att}?q=${encodeURIComponent(buyer.email.slice(2, 10).toUpperCase())}`, {
    token: staffA.token,
  });
  expectEq(q1.json?.items?.length, 3, '?q= case-insensitive substring of email', 'SPEC.md:295');
  const q2 = await get(`${att}?q=${encodeURIComponent('zzz-no-match')}`, { token: staffA.token });
  expectEq(q2.json?.items?.length, 0, '?q= with no match → empty', 'SPEC.md:295');
  const q3 = await get(`${att}?q=${encodeURIComponent('%')}`, { token: staffA.token });
  expectEq(q3.json?.items?.length, 0, '?q=% matches literally (no wildcard)', 'SPEC.md:295');
  const q4 = await get(`${att}?q=${encodeURIComponent('_')}`, { token: staffA.token });
  expectEq(q4.json?.items?.length, 0, '?q=_ matches literally (no wildcard)', 'SPEC.md:295');
  expectStatus(
    await get(`${att}?q=${encodeURIComponent("' OR 1=1 --")}`, { token: staffA.token }),
    200,
    undefined,
    'injection in ?q=',
    'SPEC.md:350',
  );
  expectStatus(
    await get(`${att}?q=${encodeURIComponent('x'.repeat(5000))}`, { token: staffA.token }),
    400,
    'validation_error',
    'huge ?q=',
    'SPEC.md:350',
  );
  fx.checkin = { org, event, tt, buyer };
}

export async function csvProbes(fx) {
  const { ownerA, staffA, ownerB, attendee } = fx;
  const org = await createOrg(ownerA.token);
  await addMember(ownerA.token, org.id, staffA.email, 'staff');
  const event = await createEvent(ownerA.token, org.id);
  const vip = await createTicketType(ownerA.token, org.id, event.id, { name: 'VIP', price_cents: 5000, quantity: 5 });
  const gen = await createTicketType(ownerA.token, org.id, event.id, {
    name: 'General',
    price_cents: 100,
    quantity: 3000,
  });
  const imp = `/api/orgs/${org.id}/events/${event.id}/attendees/import`;
  const exp = `/api/orgs/${org.id}/events/${event.id}/attendees.csv`;
  const send = (content, token = staffA.token, name = 'a.csv', ct = 'text/csv') =>
    upload('POST', imp, token, content, name, ct);

  const file1 = csv([
    ['alice@example.com', 'Alice', 'VIP'],
    ['not-an-email', 'Bob', 'VIP'],
    ['carol@example.com', 'Carol', 'Nope Type'],
    ['dave@example.com', '=HYPERLINK("http://evil.example","click")', 'General'],
    ['erin@example.com', '+1-555', 'General'],
    ['frank@example.com', '-1', 'General'],
    ['gus@example.com', '@SUM(A1:A9)', 'General'],
    ['heidi@example.com', '\t=cmd|"/C calc"!A0', 'General'],
    ['ivan@example.com', 'Pct%Name', 'general'],
    ['judy@example.com', 'Under_score', 'GENERAL'],
    ['', 'NoEmail', 'General'],
    ['kim@example.com', 'Quoted "name", with comma', 'General'],
  ]);
  expectStatus(await send(file1, null), 401, 'unauthenticated', 'import without token', 'SPEC.md:59');
  expectStatus(await send(file1, attendee.token), 404, 'not_found', 'non-member imports', 'SPEC.md:112,119');
  expectStatus(await send(file1, ownerB.token), 404, 'not_found', 'cross-tenant import', 'SPEC.md:67');
  const r1 = await send(file1);
  expectStatus(r1, 200, undefined, 'CSV import', 'SPEC.md:282');
  expectEq(Object.keys(r1.json || {}).sort(), ['errors', 'imported'], 'import body {imported, errors}', 'SPEC.md:282');
  expectEq(r1.json?.imported, 9, 'valid rows imported (formula names included)', 'SPEC.md:300-301');
  expectEq(
    r1.json?.errors?.map((e) => e.row).sort((a, b) => a - b),
    [2, 3, 11],
    'errors report data rows numbered from 1',
    'SPEC.md:301',
  );
  expectTrue(
    r1.json?.errors?.every((e) => typeof e.reason === 'string' && Object.keys(e).sort().join() === 'reason,row'),
    'errors are {row, reason}',
    '{row, reason}',
    'SPEC.md:301',
    r1.json?.errors?.[0],
  );
  const detail = await get(`/api/orgs/${org.id}/events/${event.id}`, { token: ownerA.token });
  expectEq(
    detail.json?.ticket_types?.find((t) => t.id === vip.id)?.remaining,
    4,
    'complimentary tickets reduce remaining',
    'SPEC.md:300',
  );
  const ledger = await get(`/api/orgs/${org.id}/ledger`, { token: ownerA.token });
  expectEq(ledger.json?.summary?.gross_cents, 0, 'complimentary tickets write no ledger entry', 'SPEC.md:300');
  const att = await get(`/api/orgs/${org.id}/events/${event.id}/attendees`, { token: staffA.token });
  expectEq(att.json?.items?.length, 9, 'imported tickets appear in the attendee list', 'SPEC.md:281,300');
  expectEq(
    (
      await get(`/api/orgs/${org.id}/events/${event.id}/attendees?q=${encodeURIComponent('%')}`, {
        token: staffA.token,
      })
    ).json?.items?.map((t) => t.holder_name),
    ['Pct%Name'],
    '?q=% finds only the literal percent',
    'SPEC.md:295',
  );
  expectEq(
    (
      await get(`/api/orgs/${org.id}/events/${event.id}/attendees?q=${encodeURIComponent('r_s')}`, {
        token: staffA.token,
      })
    ).json?.items?.map((t) => t.holder_name),
    ['Under_score'],
    '?q=_ finds only the literal underscore',
    'SPEC.md:295',
  );
  const mine = await get('/api/me/tickets', {
    token: (await register('x', { email: 'x@x.invalid' }).catch(() => ({ token: staffA.token }))).token,
  });
  void mine;

  // Over remaining → 409 sold_out, nothing created.
  const over = csv(Array.from({ length: 5 }, (_, i) => [`v${i}@example.com`, `V${i}`, 'VIP']));
  expectStatus(await send(over), 409, 'sold_out', 'import needing more than remaining (5 > 4 VIP)', 'SPEC.md:302');
  expectEq(
    (await get(`/api/orgs/${org.id}/events/${event.id}/attendees`, { token: staffA.token })).json?.items?.length,
    9,
    'rejected import created nothing',
    'SPEC.md:302',
  );
  const exact = csv(Array.from({ length: 4 }, (_, i) => [`v${i}@example.com`, `V${i}`, 'VIP']));
  expectEq((await send(exact)).json?.imported, 4, 'import of exactly remaining succeeds', 'SPEC.md:302');

  // Row and size limits.
  const rows1001 = csv(Array.from({ length: 1001 }, (_, i) => [`r${i}@example.com`, `R${i}`, 'General']));
  expectStatus(await send(rows1001), 413, 'payload_too_large', '1,001 data rows', 'SPEC.md:303');
  const rows1000 = csv(Array.from({ length: 1000 }, (_, i) => [`k${i}@example.com`, `K${i}`, 'General']));
  const r1000 = await send(rows1000);
  expectEq(
    { s: r1000.status, n: r1000.json?.imported },
    { s: 200, n: 1000 },
    'exactly 1,000 data rows import',
    'SPEC.md:303',
  );
  const header = 'email,name,ticket_type\r\n';
  const bigName = (size) =>
    header +
    `big@example.com,${'n'.repeat(size - header.length - 'big@example.com,'.length - ',General\r\n'.length)},General\r\n`;
  const overSize = bigName(1_048_577);
  expectEq(Buffer.byteLength(overSize), 1_048_577, 'oversize fixture is 1,048,577 bytes', 'SPEC.md:303');
  expectStatus(await send(overSize), 413, 'payload_too_large', 'file of 1,048,577 bytes', 'SPEC.md:303');
  const atSize = await send(bigName(1_048_576));
  expectTrue(
    atSize.status !== 413,
    'file of exactly 1,048,576 bytes is not too large',
    'not 413',
    'SPEC.md:303',
    `${atSize.status} ${atSize.json?.error?.code ?? ''}`,
  );
  expectStatus(
    await req('POST', imp, { token: staffA.token, body: { file: 'x' } }),
    400,
    undefined,
    'import with JSON instead of multipart',
    'SPEC.md:282',
  );
  const noFile = multipart([{ name: 'other', filename: 'a.csv', contentType: 'text/csv', content: file1 }]);
  expectStatus(
    await req('POST', imp, { token: staffA.token, raw: noFile.raw, contentType: noFile.contentType }),
    400,
    undefined,
    'multipart without a file field',
    'SPEC.md:282',
  );
  expectStatus(
    await send('garbage,without,headers\r\n1,2,3\r\n'),
    400,
    'validation_error',
    'CSV without the expected header',
    'SPEC.md:299',
  );
  expectStatus(
    await send(Buffer.from([0xff, 0xfe, 0x00, 0x41])),
    400,
    'validation_error',
    'non-UTF-8 file',
    'SPEC.md:299',
  );
  expectStatus(await send('email,name,ticket_type\r\n'), 200, undefined, 'header-only file', 'SPEC.md:301');

  // Export.
  expectStatus(
    await get(exp, { token: attendee.token }),
    404,
    'not_found',
    'non-member exports CSV',
    'SPEC.md:112,119',
  );
  expectStatus(await get(exp, { token: ownerB.token }), 404, 'not_found', 'cross-tenant export', 'SPEC.md:67');
  expectStatus(await get(exp), 401, 'unauthenticated', 'export without token', 'SPEC.md:59');
  const ex = await get(exp, { token: staffA.token });
  expectStatus(ex, 200, undefined, 'CSV export', 'SPEC.md:283');
  expectTrue(
    (ex.headers.get('content-type') || '').startsWith('text/csv'),
    'export content type',
    'text/csv',
    'SPEC.md:283',
    ex.headers.get('content-type'),
  );
  const rows = parseCsv(ex.text);
  expectEq(
    rows[0],
    ['ticket_id', 'email', 'name', 'ticket_type', 'status', 'checked_in_at'],
    'export header columns',
    'SPEC.md:307',
  );
  expectEq(rows.length - 1, 9 + 4 + 1000, 'export has every ticket', 'SPEC.md:307');
  const dangerous = rows
    .slice(1)
    .flatMap((r) => r)
    .filter((c) => /^[=+\-@\t\r]/.test(c));
  expectEq(dangerous, [], 'no exported cell starts with = + - @ tab or CR (formula injection)', 'SPEC.md:308');
  const names = rows.slice(1).map((r) => r[2]);
  expectTrue(
    names.some((n) => n.includes('HYPERLINK')),
    'formula-looking names are kept (neutralised), not dropped',
    'HYPERLINK name present',
    'SPEC.md:308',
    names.filter((n) => n.includes('HYPERLINK')),
  );
  expectTrue(
    !ex.text.includes('\n') || /\r\n/.test(ex.text),
    'CSV line endings CRLF or LF only',
    'ok',
    'SPEC.md:308',
    'ok',
  );
  expectEq(
    rows
      .slice(1)
      .map((r) => r[4])
      .every((s) => ['valid', 'void', 'checked_in'].includes(s)),
    true,
    'status column values',
    'SPEC.md:100,307',
  );
  fx.csv = { org, event, vip, gen };
}

export async function coverProbes(fx) {
  const { ownerA, staffA, ownerB, attendee } = fx;
  const { org, event } = await publishedEvent(ownerA);
  const draft = await createEvent(ownerA.token, org.id);
  const path = `/api/orgs/${org.id}/events/${event.id}/cover`;
  const pub = `/api/events/${event.id}/cover`;
  const png = validPng('rt');
  const jpg = validJpeg('rt');

  expectStatus(await get(pub), 404, 'not_found', 'public cover before upload', 'SPEC.md:285,315');
  expectEq(
    (await get(`/api/events/${event.id}`)).json?.event?.cover_url,
    null,
    'cover_url null before upload',
    'SPEC.md:315',
  );
  expectStatus(
    await upload('PUT', path, undefined, png, 'a.png', 'image/png'),
    401,
    'unauthenticated',
    'cover upload without token',
    'SPEC.md:59',
  );
  expectStatus(
    await upload('PUT', path, attendee.token, png, 'a.png', 'image/png'),
    404,
    'not_found',
    'non-member uploads cover',
    'SPEC.md:112,119',
  );
  expectStatus(
    await upload('PUT', path, ownerB.token, png, 'a.png', 'image/png'),
    404,
    'not_found',
    'cross-tenant cover upload',
    'SPEC.md:67',
  );
  const up = await upload('PUT', path, staffA.token, png, 'whatever.txt', 'text/plain');
  expectStatus(up, 200, undefined, 'staff uploads PNG (wrong filename and Content-Type ignored)', 'SPEC.md:284,312');
  expectEq(Object.keys(up.json || {}), ['cover_url'], 'cover upload body {cover_url}', 'SPEC.md:284');
  const served = await get(pub);
  expectEq(
    { s: served.status, ct: served.headers.get('content-type'), same: Buffer.compare(served.buf, png) === 0 },
    { s: 200, ct: 'image/png', same: true },
    'public cover served as image/png with the uploaded bytes',
    'SPEC.md:285,314',
  );
  const ev = await get(`/api/events/${event.id}`);
  expectTrue(
    typeof ev.json?.event?.cover_url === 'string' && ev.json.event.cover_url.length > 0,
    'event cover_url set after upload',
    'string',
    'SPEC.md:315',
    ev.json?.event?.cover_url,
  );
  const viaUrl = await get(ev.json?.event?.cover_url?.replace(/^https?:\/\/[^/]+/, '') || pub);
  expectStatus(viaUrl, 200, undefined, 'cover_url is fetchable', 'SPEC.md:315');
  const upJ = await upload('PUT', path, ownerA.token, jpg, 'b.png', 'image/png');
  expectStatus(upJ, 200, undefined, 'upload JPEG (mislabelled as PNG) replaces cover', 'SPEC.md:312,314');
  const servedJ = await get(pub);
  expectEq(
    { ct: servedJ.headers.get('content-type'), same: Buffer.compare(servedJ.buf, jpg) === 0 },
    { ct: 'image/jpeg', same: true },
    'new upload replaces the old one, served as image/jpeg',
    'SPEC.md:314',
  );
  // Fake magic bytes.
  const gif = Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(200, 1)]);
  expectStatus(
    await upload('PUT', path, ownerA.token, gif, 'cover.png', 'image/png'),
    400,
    'unsupported_media_type',
    'GIF bytes with .png name and image/png type',
    'SPEC.md:312',
  );
  expectStatus(
    await upload(
      'PUT',
      path,
      ownerA.token,
      Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'),
      'cover.png',
      'image/png',
    ),
    400,
    'unsupported_media_type',
    'SVG with script, labelled PNG',
    'SPEC.md:312',
  );
  expectStatus(
    await upload('PUT', path, ownerA.token, Buffer.from('plain text'), 'cover.jpg', 'image/jpeg'),
    400,
    'unsupported_media_type',
    'text labelled JPEG',
    'SPEC.md:312',
  );
  expectStatus(
    await upload('PUT', path, ownerA.token, Buffer.alloc(0), 'cover.png', 'image/png'),
    400,
    'unsupported_media_type',
    'empty file',
    'SPEC.md:312',
  );
  const sigOnly = Buffer.concat([PNG_SIGNATURE, Buffer.from('<html><script>alert(1)</script></html>')]);
  const sig = await upload('PUT', path, ownerA.token, sigOnly, 'cover.png', 'image/png');
  expectStatus(sig, 400, 'unsupported_media_type', 'PNG signature followed by HTML (fake magic bytes)', 'SPEC.md:312');
  const jpgSig = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.from('<script>alert(1)</script>')]);
  expectStatus(
    await upload('PUT', path, ownerA.token, jpgSig, 'cover.jpg', 'image/jpeg'),
    400,
    'unsupported_media_type',
    'JPEG signature followed by script',
    'SPEC.md:312',
  );
  const polyglot = Buffer.concat([
    png.subarray(0, png.length - 12),
    Buffer.from('<script>alert(1)</script>'),
    png.subarray(png.length - 12),
  ]);
  const poly = await upload('PUT', path, ownerA.token, polyglot, 'cover.png', 'image/png');
  info('PNG with script injected before IEND (polyglot)', `${poly.status} ${poly.json?.error?.code ?? 'accepted'}`);
  const stillJ = await get(pub);
  expectEq(stillJ.headers.get('content-type'), 'image/jpeg', 'rejected uploads keep the previous cover', 'SPEC.md:314');
  // Size limits.
  const maxPng = validPng('max', 5_242_880);
  expectStatus(
    await upload('PUT', path, ownerA.token, maxPng, 'max.png', 'image/png'),
    200,
    undefined,
    'PNG of exactly 5,242,880 bytes',
    'SPEC.md:313',
  );
  const overPng = validPng('over', 5_242_881);
  expectStatus(
    await upload('PUT', path, ownerA.token, overPng, 'over.png', 'image/png'),
    413,
    'payload_too_large',
    'PNG of 5,242,881 bytes',
    'SPEC.md:313',
  );
  const junkBig = Buffer.alloc(6_000_000, 0x41);
  expectStatus(
    await upload('PUT', path, ownerA.token, junkBig, 'junk.png', 'image/png'),
    413,
    'payload_too_large',
    '6 MB of junk → 413 before type check',
    'SPEC.md:69,313',
  );
  expectStatus(
    await req('PUT', path, { token: ownerA.token, body: { file: 'x' } }),
    400,
    undefined,
    'cover with JSON instead of multipart',
    'SPEC.md:284',
  );
  // Draft and cancelled events.
  expectStatus(
    await upload('PUT', `/api/orgs/${org.id}/events/${draft.id}/cover`, ownerA.token, png, 'a.png', 'image/png'),
    200,
    undefined,
    'cover upload on a draft',
    'SPEC.md:284',
  );
  expectStatus(await get(`/api/events/${draft.id}/cover`), 404, 'not_found', 'public cover of a draft', 'SPEC.md:285');
  expectStatus(
    await get(`/api/events/${uuid()}/cover`),
    404,
    'not_found',
    'public cover of unknown event',
    'SPEC.md:285',
  );
  const headers = await get(pub);
  info('cover response headers', {
    nosniff: headers.headers.get('x-content-type-options'),
    csp: headers.headers.get('content-security-policy')?.slice(0, 40),
  });
}
