#!/usr/bin/env node
// Black-box red team against a running Gatehouse (default http://localhost:8080). Expectations are SPEC.md lines.
// Prints one line per probe (PASS|FAIL|SKIP|INFO) and exits 1 on any FAIL. Run through redteam/run.sh.
import { writeFileSync } from 'node:fs';
import {
  BASE,
  HOLD_SECONDS,
  RETRY_BASE_SECONDS,
  counts,
  failures,
  get,
  register,
  createOrg,
  addMember,
  startReceiver,
  report,
  setDefaultStaff,
} from './lib.mjs';
import { contractProbes, authProbes, orgProbes } from './probes/contract-auth-orgs.mjs';
import { eventProbes, orderProbes } from './probes/events-orders.mjs';
import { refundProbes, waitlistProbes, cancelProbes } from './probes/money.mjs';
import { checkinProbes, csvProbes, coverProbes } from './probes/files.mjs';
import { webhookProbes } from './probes/webhooks.mjs';
import { teamProbes } from './probes/teams.mjs';
import { concurrencyProbes, timeProbes } from './probes/concurrency.mjs';

const out = (s) => process.stdout.write(`${s}\n`);
const only = (process.env.REDTEAM_ONLY || '').split(',').filter(Boolean);

async function main() {
  out(
    `# redteam against ${BASE} (ORDER_HOLD_SECONDS=${HOLD_SECONDS}, WEBHOOK_RETRY_BASE_SECONDS=${RETRY_BASE_SECONDS})`,
  );
  const health = await get('/api/health').catch((e) => ({ status: 0, text: String(e) }));
  if (health.status !== 200) {
    out(`FAIL  app reachable  expected 200 (SPEC.md:33)  got ${health.status} ${health.text}`);
    process.exit(1);
  }
  const receiver = await startReceiver();
  out(`# webhook receiver listening on port ${receiver.port}`);

  // Shared fixtures: org A (owner + staff), org B (owner), an unaffiliated attendee.
  const ownerA = await register('ownerA');
  const staffA = await register('staffA');
  const ownerB = await register('ownerB');
  const attendee = await register('attendee');
  const orgA = await createOrg(ownerA.token);
  const orgB = await createOrg(ownerB.token);
  await addMember(ownerA.token, orgA.id, staffA.email, 'staff');
  setDefaultStaff(staffA);
  const fx = { ownerA, staffA, ownerB, attendee, orgA, orgB, receiver, secrets: [] };

  const sections = [
    ['contract', contractProbes],
    ['auth', authProbes],
    ['orgs', orgProbes],
    ['events', eventProbes],
    ['orders', orderProbes],
    ['webhooks', webhookProbes],
    ['refunds', refundProbes],
    ['waitlist', waitlistProbes],
    ['cancel', cancelProbes],
    ['checkin', checkinProbes],
    ['csv', csvProbes],
    ['covers', coverProbes],
    ['teams', teamProbes],
    ['concurrency', concurrencyProbes],
    ['time', timeProbes],
  ];
  for (const [name, fn] of sections) {
    if (only.length && !only.includes(name)) continue;
    out(`## ${name}`);
    try {
      await fn(fx);
    } catch (err) {
      report(
        false,
        `${name} section crashed`,
        'probes run to completion',
        'redteam',
        `${err?.stack || err}`.slice(0, 400),
      );
    }
  }

  // Secrets the log scan must not find (ticket codes, webhook secrets) — written for run.sh.
  const file = process.env.REDTEAM_SECRETS_FILE;
  if (file) writeFileSync(file, [...new Set(fx.secrets.filter(Boolean))].join('\n') + '\n');
  await receiver.close();
  out(`# ${counts.pass} passed, ${counts.fail} failed, ${counts.skip} skipped`);
  if (failures.length) {
    out('# failures:');
    for (const f of failures) out(`#   ${f}`);
  }
  process.exit(counts.fail ? 1 : 0);
}

main().catch((err) => {
  out(`FAIL  redteam crashed  expected clean run (redteam)  got ${err?.stack || err}`);
  process.exit(1);
});
