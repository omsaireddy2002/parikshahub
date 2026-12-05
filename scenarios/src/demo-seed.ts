#!/usr/bin/env node
import { Client, endpointsFromEnv, waitFor } from './client';

/**
 * Demo data for the web UI and the deployed demo (docker compose run --rm demo-seed).
 *
 *  - one login per staff role;
 *  - three demo candidates (fictional people, placeholder photos), each with a
 *    login: one unpaid (to try the Pay button), one already paid through the
 *    gateway simulator, one with a fee waiver.
 *
 * Everything goes through the services' APIs; running it again changes nothing
 * (idempotency keys, upserted logins). DEMO CREDENTIALS ONLY: never reuse them.
 */

export const STAFF = [
  { username: 'controller', password: 'Controller@2026', role: 'CONTROLLER', displayName: 'Exam Controller (demo)' },
  { username: 'finance', password: 'Finance@2026', role: 'FINANCE', displayName: 'Finance Officer (demo)' },
  { username: 'expert', password: 'Expert@2026', role: 'SUBJECT_EXPERT', displayName: 'Subject Expert (demo)' },
  { username: 'scanner', password: 'Scanner@2026', role: 'SCANNING_OPERATOR', displayName: 'Scanning Operator (demo)' },
  { username: 'helpdesk', password: 'Helpdesk@2026', role: 'HELPDESK', displayName: 'Helpdesk Agent (demo)' },
  { username: 'department', password: 'Department@2026', role: 'DEPARTMENT', displayName: 'Revenue Department (demo)', departmentCode: 'DEPT-REVENUE' },
];

export const CANDIDATES = [
  { username: 'candidate1', password: 'Candidate1@2026', name: 'Asha Demo', dateOfBirth: '1998-04-17', prefs: ['D03', 'D07', 'D12'], waiver: false, pay: false },
  { username: 'candidate2', password: 'Candidate2@2026', name: 'Ravi Demo', dateOfBirth: '1999-11-02', prefs: ['D01', 'D05', 'D09'], waiver: false, pay: true },
  { username: 'candidate3', password: 'Candidate3@2026', name: 'Meena Demo', dateOfBirth: '2000-01-25', prefs: ['D10', 'D02', 'D15'], waiver: true, pay: false },
];

async function main() {
  const urls = endpointsFromEnv();
  const identity = process.env.IDENTITY_URL ?? 'http://localhost:3005';
  const client = new Client(urls, `demo-seed-${Date.now()}`);
  const rows: string[][] = [];

  for (const s of STAFF) {
    const r = await client.call('POST', `${identity}/internal/users`, s);
    if (r.status !== 201) throw new Error(`could not create ${s.username}: ${r.status} ${JSON.stringify(r.body)}`);
    rows.push([s.role, s.username, s.password, '']);
  }

  for (const [i, c] of CANDIDATES.entries()) {
    const body = {
      name: c.name,
      dateOfBirth: c.dateOfBirth,
      photoKey: `generated/placeholder-00${i + 1}.png`,
      districtPrefs: c.prefs,
      accessibility: { groundFloor: false, scribe: false },
      feeWaiver: c.waiver,
    };
    // The placeholder photos are uploaded by allocation at start; retry until they exist.
    const app = await waitFor(
      `application for ${c.name}`,
      async () => {
        const r = await client.submitApplication(body, `demo-${c.username}`);
        return (r.status === 201 || r.status === 200) && r.body;
      },
      120_000,
    );
    const login = await client.call('POST', `${identity}/internal/users`, {
      username: c.username,
      password: c.password,
      role: 'CANDIDATE',
      applicantId: app.id,
      displayName: c.name,
    });
    if (login.status !== 201) throw new Error(`could not create ${c.username}: ${JSON.stringify(login.body)}`);

    if (c.pay) {
      await waitFor('fee record', async () => (await client.getFee(app.id)).status === 200, 60_000);
      const fee = await client.getFee(app.id);
      if (fee.body.status !== 'PAID') {
        const order = await client.pay(app.id);
        if (order.body?.gatewayOrderId) await client.capture(order.body.gatewayOrderId);
        await waitFor('fee paid', async () => (await client.getFee(app.id)).body?.status === 'PAID', 60_000);
      }
    }
    rows.push(['CANDIDATE', c.username, c.password, `${c.name}, roll ${app.rollNumber}, DOB ${c.dateOfBirth}${c.waiver ? ', fee waived' : c.pay ? ', fee paid' : ', fee unpaid'}`]);
  }

  console.log('Demo logins (DEMO ONLY):');
  for (const r of rows) console.log(`  ${r[0].padEnd(18)} ${r[1].padEnd(12)} ${r[2].padEnd(18)} ${r[3]}`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
