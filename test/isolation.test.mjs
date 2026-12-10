// Tenant isolation, tested as an attacker would. Workspace B attacks workspace A's records through
// every route that takes an id, smuggles A's ids into its own records, then reads everything it
// can (including a full audit package) looking for A's data. Any success is a cross-tenant leak.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, client } from './server.mjs';
import { unzip } from '../src/zip.js';

const MARK = 'ZZTENANTA';
const today = () => new Date().toISOString().slice(0, 10);
let srv, A, B, ids, stmtId;

before(async () => {
  srv = await startServer();
  A = await client(srv.base, { username: 'iso.alice', org: `${MARK} Org` });
  B = await client(srv.base, { username: 'iso.bob', org: 'Other Org' });

  const pol = await A.post('/api/policies', { template: 'access-control' });
  const p = await A.get(`/api/policies/${pol.id}`);
  await A.put(`/api/policies/${pol.id}`, { ...p, title: `${MARK} Policy` });
  stmtId = p.statements[0].id;
  const fw = await A.post('/api/frameworks', { code: 'ZZA', name: `${MARK} framework` });
  await A.post(`/api/frameworks/${fw.id}/controls`, { controls: [{ ref: 'Z1', title: `${MARK} requirement` }] });
  const customCtl = (await A.get('/api/frameworks')).find((f) => f.id === fw.id).controls[0].id;
  const ev = await A.post('/api/evidence', { control_id: customCtl, title: `${MARK} evidence`, location: 'https://example.test', owner: 'IT', collected_on: today(), valid_days: 90 });
  const ctl = await A.post('/api/control-register', { name: `${MARK} control`, frequency: 'quarterly', framework_ids: [customCtl], statement_refs: [{ policy_id: pol.id, statement_id: stmtId }], evidence_ids: [ev.id] });
  // A second person approves the design, so the control can be tested (separation of duties).
  const { code } = await A.post('/api/invites', { role: 'approver' });
  const approver = await client(srv.base, { username: 'iso.approver', invite: code });
  await approver.post(`/api/control-register/${ctl.id}/approve-design`, {});
  await A.post(`/api/control-register/${ctl.id}/tests`, { tested_on: today(), result: 'fail', methodology: `${MARK} method`, notes: `${MARK} notes` });
  const testId = (await A.get(`/api/control-register/${ctl.id}`)).tests[0].id;
  const risk = await A.post('/api/risks', { title: `${MARK} risk`, owner: 'CISO', likelihood: 3, impact: 5, res_likelihood: 2, res_impact: 5, treatment: 'Mitigate', status: 'Open', org_control_ids: [ctl.id] });
  const exc = await A.post('/api/exceptions', { policy_id: pol.id, title: `${MARK} exception`, justification: 'A justification long enough to pass.', likelihood: 2, impact: 2, expires_at: new Date(Date.now() + 30 * 864e5).toISOString().slice(0, 10) });
  const fnd = await A.post('/api/findings', { title: `${MARK} finding`, severity: 'High', policy_id: pol.id, statement_id: stmtId, owner_id: A.user.id });
  const ven = await A.post('/api/vendors', { name: `${MARK} vendor`, criticality: 'High', data_access: 'confidential', owner_id: A.user.id });
  const rep = await A.post(`/api/vendors/${ven.id}/reports`, { filename: 'soc2.pdf', report_type: 'SOC 2 Type II', content_base64: Buffer.from(`%PDF-1.4 ${MARK}`).toString('base64') });
  const ast = await A.post('/api/assets', { name: `${MARK} asset`, asset_type: 'System', classification: 'Internal', environment: 'Production', scope_tags: ['ISO27001'] });
  await A.post('/api/invites', { role: 'analyst' });
  const invite = (await A.get('/api/invites'))[0].id;
  ids = {
    policy: pol.id, framework: fw.id, customCtl, evidence: ev.id, control: ctl.id, test: testId, risk: risk.id, exception: exc.id, finding: fnd.id,
    vendor: ven.id, report: rep.id, asset: ast.id, user: A.user.id, invite, cid: A.credentialId,
  };
});
after(() => srv.stop());

const send = (who, method, p, body) => fetch(srv.base + p, {
  method, headers: { 'Content-Type': 'application/json', Origin: srv.base, Cookie: who.cookieHeader(), 'X-CSRF-Token': who.csrf() },
  body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
});

test('every id route refuses another workspace\'s records', async () => {
  const routes = [
    'GET /api/policies/:policy', 'GET /api/policies/:policy/revisions/1', 'PUT /api/policies/:policy', 'DELETE /api/policies/:policy',
    'POST /api/policies/:policy/submit', 'POST /api/policies/:policy/approve', 'POST /api/policies/:policy/reject', 'POST /api/policies/:policy/publish',
    'POST /api/policies/:policy/revise', 'POST /api/policies/:policy/retire', 'POST /api/policies/:policy/attest',
    'GET /api/controls/:customCtl', 'DELETE /api/frameworks/:framework', 'POST /api/frameworks/:framework/controls',
    'PUT /api/evidence/:evidence', 'DELETE /api/evidence/:evidence',
    'GET /api/control-register/:control', 'PUT /api/control-register/:control', 'POST /api/control-register/:control/approve-design',
    'POST /api/control-register/:control/status', 'POST /api/control-register/:control/tests', 'POST /api/control-tests/:test/close',
    'PUT /api/risks/:risk', 'DELETE /api/risks/:risk', 'GET /api/risks/:risk/trace',
    'POST /api/exceptions/:exception/decide', 'POST /api/exceptions/:exception/close',
    'GET /api/findings/:finding', 'PUT /api/findings/:finding', 'POST /api/findings/:finding/start', 'POST /api/findings/:finding/request-closure',
    'POST /api/findings/:finding/approve-closure', 'POST /api/findings/:finding/reject-closure', 'POST /api/findings/:finding/accept-risk',
    'GET /api/vendors/:vendor', 'PUT /api/vendors/:vendor', 'POST /api/vendors/:vendor/assess', 'POST /api/vendors/:vendor/reports', 'POST /api/vendors/:vendor/status',
    'GET /api/vendor-reports/:report/download', 'POST /api/vendor-reports/:report/review',
    'PUT /api/assets/:asset', 'POST /api/assets/:asset/status',
    'PUT /api/users/:user', 'POST /api/users/:user/recovery', 'GET /api/users/:user/passkeys', 'DELETE /api/users/:user/passkeys/:cid',
    'DELETE /api/invites/:invite', 'DELETE /api/auth/passkeys/:cid',
  ];
  // A complete, valid-looking body, so a missing workspace check cannot hide behind a validation error.
  const body = {
    title: 'hijack', name: 'hijack', status: 'retired', reason: 'hijack attempt reason', note: 'hijack attempt note', decision: 'Approved',
    tested_on: today(), result: 'pass', methodology: 'hijack methodology', role: 'admin', active: true, revokeExisting: true,
    severity: 'Low', owner: 'x', likelihood: 1, impact: 1, res_likelihood: 1, res_impact: 1, treatment: 'Accept', criticality: 'Low', data_access: 'none',
    asset_type: 'System', classification: 'Internal', environment: 'Production', scope_tags: [], frequency: 'annual', framework_ids: [], statement_refs: [],
    location: 'https://x.test', collected_on: today(), valid_days: 30, control_id: ids.customCtl, controls: [{ ref: 'H1', title: 'hijack' }],
  };
  const accepted = [];
  for (const r of routes) {
    const [method, pattern] = r.split(' ');
    const p = pattern.replace(/:(\w+)/g, (_, k) => encodeURIComponent(ids[k]));
    const res = await send(B, method, p, body);
    const text = await res.text();
    if (res.ok || text.includes(MARK)) accepted.push(`${method} ${p} → ${res.status}`);
  }
  assert.deepEqual(accepted, []);
  assert.equal((await A.get(`/api/policies/${ids.policy}`)).title, `${MARK} Policy`, "A's data is unchanged");
  assert.equal((await A.get('/api/auth/me')).user.role, 'admin');
});

test("another workspace's ids are rejected or dropped when linked from your own records", async () => {
  const rb = { title: 'B risk', owner: 'x', likelihood: 1, impact: 1, res_likelihood: 1, res_impact: 1, treatment: 'Accept', status: 'Open' };
  await B.post('/api/risks', { ...rb, policy_ids: [ids.policy], control_ids: [ids.customCtl], org_control_ids: [ids.control] }).catch(() => {});
  await B.post('/api/control-register', { name: 'B control', frequency: 'annual', framework_ids: [ids.customCtl], statement_refs: [], evidence_ids: [ids.evidence] }).catch(() => {});
  await B.post('/api/assets', { name: 'B asset', asset_type: 'System', classification: 'Internal', environment: 'Production', scope_tags: [], policy_ids: [ids.policy], control_ids: [ids.control], risk_ids: [ids.risk] }).catch(() => {});
  const rejected = (e) => e.status >= 400 && e.status < 500;
  await assert.rejects(B.post('/api/findings', { title: 'B finding', severity: 'Low', policy_id: ids.policy }), rejected);
  await assert.rejects(B.post('/api/findings', { title: 'B finding', severity: 'Low', risk_id: ids.risk }), rejected);
  await assert.rejects(B.post('/api/findings', { title: 'B finding', severity: 'Low', control_id: ids.control }), rejected);
  await assert.rejects(B.post('/api/findings', { title: 'B finding', severity: 'Low', owner_id: ids.user }), rejected);
  await assert.rejects(B.post('/api/exceptions', { policy_id: ids.policy, title: 'B exc', justification: 'A justification long enough.', likelihood: 1, impact: 1, expires_at: today() }), rejected);
  await assert.rejects(B.post('/api/evidence', { control_id: ids.customCtl, title: 'B ev', location: 'https://x.test', owner: 'x', collected_on: today(), valid_days: 30 }), rejected);
  await assert.rejects(B.post('/api/control-register', { name: 'B control 2', frequency: 'annual', framework_ids: [], statement_refs: [{ policy_id: ids.policy, statement_id: stmtId }] }), rejected);
  await assert.rejects(B.post('/api/vendors', { name: 'B vendor', criticality: 'Low', data_access: 'none', owner_id: ids.user }), rejected);
  for (const r of await B.get('/api/risks')) assert.deepEqual([r.policy_ids, r.control_ids, r.org_control_ids], [[], [], []]);
  for (const c of await B.get('/api/control-register')) assert.deepEqual([c.framework_ids, c.evidence_ids], [[], []]);
  for (const a of await B.get('/api/assets')) assert.deepEqual([a.policy_ids, a.control_ids, a.risk_ids], [[], [], []]);
});

test("nothing another workspace can read contains this workspace's data", async () => {
  const reads = ['/api/policies', '/api/risks', '/api/findings', '/api/exceptions', '/api/evidence', '/api/control-register', '/api/control-register-statements',
    '/api/vendors', '/api/assets', '/api/frameworks', '/api/meta', '/api/dashboard', '/api/people', '/api/users', '/api/invites', '/api/audit', '/api/audit/export',
    '/api/audit/verify', '/api/attestations', '/api/soa', '/api/soa/revisions', '/api/soa/export?format=csv', '/api/settings', '/api/audit-package/preview', '/api/audit-package/history'];
  for (const r of await B.get('/api/risks')) reads.push(`/api/risks/${r.id}/trace`);
  for (const c of await B.get('/api/control-register')) reads.push(`/api/control-register/${c.id}`);
  const leaks = [];
  for (const p of reads) if ((await (await B.raw(p)).text()).includes(MARK)) leaks.push(p);
  const zr = await send(B, 'POST', '/api/audit-package', { scope: 'all' });
  assert.equal(zr.status, 200);
  for (const f of unzip(Buffer.from(await zr.arrayBuffer()))) if (f.data.toString('latin1').includes(MARK)) leaks.push(`package: ${f.name}`);
  assert.deepEqual(leaks, []);
});
