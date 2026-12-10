// Operator alerts: safe content, throttling, and the message format for each webhook kind.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createAlerter, scrubPath } from '../src/alerts.js';

test('scrubPath removes ids but keeps route names', () => {
  assert.equal(scrubPath('/api/policies/42/versions/7?x=secret'), '/api/policies/:id/versions/:id');
  assert.equal(scrubPath('/api/users/3f2a9c1e-77aa-4c1b-9d2e-0a1b2c3d4e5f/passkeys/AbC123_xyz-987654'), '/api/users/:id/passkeys/:id');
  assert.equal(scrubPath('/api/control-objectives/audit-package'), '/api/control-objectives/audit-package');
});

test('alerts are off without a webhook and refuse non-https', async () => {
  const a = createAlerter({ webhook: '' });
  assert.equal(a.enabled, false);
  assert.equal(await a.alert('k', 'm'), false);
  assert.throws(() => createAlerter({ webhook: 'http://ntfy.sh/x' }), /https/);
  assert.throws(() => createAlerter({ webhook: 'not a url' }), /valid URL/);
});

test('message format follows the receiver, and repeats are throttled', async () => {
  const calls = [];
  let t = 0;
  const fetchImpl = async (url, opts) => { calls.push({ url: String(url), ...opts }); return { ok: true, status: 200 }; };
  const mk = (webhook) => createAlerter({ webhook, fetchImpl, now: () => t, perHour: 3 });

  await mk('https://ntfy.sh/my-topic').alert('k', 'backup failed');
  assert.equal(calls[0].headers['Content-Type'], 'text/plain; charset=utf-8');
  assert.equal(calls[0].body, 'MandateGRC: backup failed');
  await mk('https://hooks.slack.com/services/x').alert('k', 'm');
  assert.deepEqual(JSON.parse(calls[1].body), { text: 'MandateGRC: m' });
  await mk('https://discord.com/api/webhooks/x').alert('k', 'm');
  assert.deepEqual(JSON.parse(calls[2].body), { content: 'MandateGRC: m' });

  calls.length = 0;
  const a = mk('https://ntfy.sh/t');
  assert.equal(await a.alert('same', '1'), true);
  assert.equal(await a.alert('same', '2'), false, 'same key within the hour is dropped');
  assert.equal(await a.alert('b', '3'), true);
  assert.equal(await a.alert('c', '4'), true);
  assert.equal(await a.alert('d', '5'), false, 'at most perHour alerts in total');
  t += 3600_000;
  assert.equal(await a.alert('same', '6'), true, 'allowed again after an hour');
  assert.equal(calls.length, 4);
});

test('a failing webhook never throws', async () => {
  const a = createAlerter({ webhook: 'https://ntfy.sh/t', fetchImpl: async () => { throw new TypeError('network down'); } });
  assert.equal(await a.alert('k', 'm'), false);
});
