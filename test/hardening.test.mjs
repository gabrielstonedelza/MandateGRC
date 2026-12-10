// Week 1 production hardening: canonical host, rate-limit keys, step-up checks, sign-up caps.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { startServer } from './server.mjs';
import { rateKey, clientIp } from '../src/net.js';

const rawGet = (port, path, host) => new Promise((resolve, reject) => {
  const req = http.request({ host: '127.0.0.1', port, path, method: 'GET', headers: { Host: host } }, (res) => { res.resume(); res.on('end', () => resolve(res)); });
  req.on('error', reject); req.end();
});

test('rate-limit keys: IPv4 as is, IPv4-mapped unwrapped, IPv6 grouped by /64', () => {
  assert.equal(rateKey('203.0.113.7'), '203.0.113.7');
  assert.equal(rateKey('::ffff:203.0.113.7'), '203.0.113.7');
  assert.equal(rateKey('2001:db8:1:2:aaaa:bbbb:cccc:dddd'), '2001:db8:1:2::/64');
  assert.equal(rateKey('2001:db8:1:2::1'), '2001:db8:1:2::/64', 'two addresses in one /64 share a bucket');
  assert.equal(rateKey('2001:db8::1'), '2001:db8:0:0::/64');
  assert.equal(rateKey('[2001:DB8:0001:0002::9]'), '2001:db8:1:2::/64');
  assert.equal(rateKey('fe80::1%en0'), 'fe80:0:0:0::/64');
});

test('client address: proxy headers trusted only when configured, Fly-Client-IP only on Fly', () => {
  const req = (headers) => ({ headers, socket: { remoteAddress: '10.0.0.1' } });
  const spoof = { 'fly-client-ip': '6.6.6.6', 'x-forwarded-for': '6.6.6.6, 198.51.100.4' };
  assert.equal(clientIp(req(spoof), { trustProxy: false }), '10.0.0.1', 'no proxy: headers ignored');
  assert.equal(clientIp(req(spoof), { trustProxy: true, onFly: false }), '198.51.100.4', 'behind Caddy: last X-Forwarded-For, not Fly-Client-IP');
  assert.equal(clientIp(req({ 'fly-client-ip': '192.0.2.9' }), { trustProxy: true, onFly: true }), '192.0.2.9');
});

test('production redirects every other hostname to the canonical origin', async () => {
  const port = 4900 + Math.floor(Math.random() * 90);
  const srv = await startServer({ port, env: { NODE_ENV: 'production', MANDATEGRC_ORIGIN: `https://localhost:${port}`, TRUST_PROXY: '0' } });
  try {
    const r = await rawGet(port, '/login?x=1', 'www.example.test');
    assert.equal(r.statusCode, 308);
    assert.equal(r.headers.location, `https://localhost:${port}/login?x=1`);
    const api = await rawGet(port, '/api/meta', `127.0.0.1:${port}`);
    assert.equal(api.statusCode, 308, 'bare IP addresses are redirected too');
    assert.equal((await rawGet(port, '/healthz', 'fly-internal')).statusCode, 200, 'health checks answer on any host');
    assert.equal((await rawGet(port, '/', `localhost:${port}`)).statusCode, 200, 'the canonical host is served');
  } finally { srv.stop(); }
});

test('sensitive actions need a recent passkey confirmation; routine ones do not', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { client } = await import('./server.mjs');
  const srv = await startServer();
  try {
    const admin = await client(srv.base, { username: 'step.admin' });
    const other = await client(srv.base, { username: 'step.other', org: 'Other Org' });
    // Right after sign-in the session is verified: sensitive actions just work.
    assert.ok((await admin.post('/api/auth/link-code')).code);
    const { code } = await admin.post('/api/invites', { role: 'analyst' });
    const analyst = await client(srv.base, { username: 'step.analyst', invite: code });

    // Ten minutes later (simulated), the same actions are refused until the passkey is confirmed again.
    const db = new DatabaseSync(srv.dbPath);
    db.prepare('UPDATE sessions SET verified_at = ?').run(Date.now() - 10 * 60_000);
    db.close();
    const refused = (e) => e.status === 403 && e.data.code === 'reauth_required';
    await assert.rejects(admin.post('/api/auth/link-code'), refused, 'sign-in code for another browser');
    await assert.rejects(admin.post('/api/invites', { role: 'admin' }), refused, 'inviting a user');
    await assert.rejects(admin.put(`/api/users/${analyst.user.id}`, { name: 'Step Analyst', role: 'admin', active: true }), refused, 'changing a role');
    await assert.rejects(admin.post(`/api/users/${analyst.user.id}/recovery`, {}), refused, 'issuing a recovery code');
    await assert.rejects(admin.post('/api/auth/passkeys/verify', { challengeId: 'x', credential: {} }), refused, 'adding a passkey');
    await assert.rejects(admin.del(`/api/auth/passkeys/${admin.credentialId}`), refused, 'removing a passkey');
    // Routine work and harmless steps are not interrupted.
    await admin.put(`/api/users/${analyst.user.id}`, { name: 'Renamed Analyst', role: 'analyst', active: true });
    assert.ok((await admin.post('/api/auth/passkeys/options')).challengeId, 'options are prefetched on page load, so they stay open');
    assert.ok((await admin.post('/api/policies', { template: 'access-control' })).id);

    // Another workspace's passkey cannot confirm this session.
    const o = await admin.post('/api/auth/reauth/options');
    await assert.rejects(admin.post('/api/auth/reauth/verify', { challengeId: o.challengeId, credential: { id: other.credentialId, clientDataJSON: 'e30', authenticatorData: 'AA', signature: 'AA' } }),
      (e) => e.status === 401);

    // Confirming with the user's own passkey unlocks the action, and is audited.
    await admin.reauth();
    assert.ok((await admin.post('/api/auth/link-code')).code);
    const log = await admin.get('/api/audit?q=auth.reauthenticated');
    assert.equal(log.rows.length, 1);
  } finally { srv.stop(); }
});

test('sign-ups can be paused, and are capped across all visitors without counting failures', async () => {
  const { client } = await import('./server.mjs');
  const post = (base, p, body) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base }, body: JSON.stringify(body) })
    .then(async (r) => ({ status: r.status, body: await r.json() }));

  const closed = await startServer({ env: { MANDATEGRC_SIGNUP: 'closed' } });
  try {
    assert.deepEqual(await (await fetch(closed.base + '/api/auth/config')).json(), { signup: 'closed' });
    const r = await post(closed.base, '/api/auth/signup/options', {});
    assert.equal(r.status, 403);
    assert.equal(r.body.code, 'signup_closed');
    await assert.rejects(client(closed.base), (e) => e.status === 403);
  } finally { closed.stop(); }

  const capped = await startServer({ env: { MANDATEGRC_SIGNUPS_PER_HOUR: '2' } });
  try {
    assert.deepEqual(await (await fetch(capped.base + '/api/auth/config')).json(), { signup: 'open' });
    // Failed sign-ups (bad challenge) do not use up the cap.
    for (let i = 0; i < 3; i++) assert.equal((await post(capped.base, '/api/auth/signup/verify', { challengeId: 'nope', username: `fail${i}`, org_name: 'Nope' })).status, 400);
    await client(capped.base, { org: 'First' });
    await client(capped.base, { org: 'Second' });
    await assert.rejects(client(capped.base, { org: 'Third' }), (e) => e.status === 429 && e.data.code === 'signup_busy');
  } finally { capped.stop(); }
});
