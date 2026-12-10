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
