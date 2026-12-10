// Encrypted off-site backups: signing, encryption, tar round trip, and a full upload/restore
// against a local stand-in for an S3 bucket.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { signV4, offsiteConfig, createEncryptedBackup, decryptBackup, untar, runOffsiteBackup, listBackups, downloadBackup } from '../src/offsite.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'mgrc-offsite-'));

function makeDataDir() {
  const dir = tmp();
  const db = new DatabaseSync(path.join(dir, 'mandate.db'));
  db.exec("CREATE TABLE t (v TEXT); INSERT INTO t VALUES ('secret-policy-text')");
  db.close();
  const long = 'org-' + 'x'.repeat(40);
  fs.mkdirSync(path.join(dir, 'uploads', long), { recursive: true });
  fs.writeFileSync(path.join(dir, 'uploads', long, 'a'.repeat(64) + '.pdf'), Buffer.alloc(1500, 7));
  return { dir, uploadName: `uploads/${long}/${'a'.repeat(64)}.pdf` };
}

test('signV4 matches the AWS documentation example', () => {
  // docs.aws.amazon.com, "Create a signed AWS API request" (IAM ListUsers example).
  const h = signV4({
    method: 'GET', url: 'https://iam.amazonaws.com/?Action=ListUsers&Version=2010-05-08',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8' },
    payloadHash: crypto.createHash('sha256').update('').digest('hex'),
    region: 'us-east-1', service: 'iam', accessKeyId: 'AKIDEXAMPLE',
    secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY', date: new Date('2015-08-30T12:36:00Z'),
  });
  assert.match(h.authorization, /SignedHeaders=content-type;host;x-amz-date, Signature=5d672d79c15b13162d9279b0855cfba6789a8edb4c82c400e06b5924a6f2b5d7$/);
});

test('offsiteConfig: off when unset, refuses partial or weak settings', () => {
  assert.equal(offsiteConfig({}), null);
  assert.throws(() => offsiteConfig({ MANDATEGRC_BACKUP_S3_BUCKET: 'b' }), /missing: .*ENDPOINT/);
  const full = {
    MANDATEGRC_BACKUP_S3_ENDPOINT: 'https://s3.example.com', MANDATEGRC_BACKUP_S3_BUCKET: 'b',
    MANDATEGRC_BACKUP_S3_ACCESS_KEY_ID: 'id', MANDATEGRC_BACKUP_S3_SECRET_ACCESS_KEY: 's',
    MANDATEGRC_BACKUP_KEY: crypto.randomBytes(32).toString('base64'),
  };
  assert.equal(offsiteConfig(full).key.length, 32);
  assert.throws(() => offsiteConfig({ ...full, MANDATEGRC_BACKUP_KEY: 'short' }), /32 random bytes/);
  assert.throws(() => offsiteConfig({ ...full, MANDATEGRC_BACKUP_S3_ENDPOINT: 'http://s3.example.com' }), /https/);
});

test('backup file is encrypted, tamper-evident, and restores to the same data', async () => {
  const { dir, uploadName } = makeDataDir();
  const key = crypto.randomBytes(32);
  const out = path.join(tmp(), 'b.enc');
  const r = await createEncryptedBackup(dir, out, key);
  const buf = fs.readFileSync(out);
  assert.equal(r.bytes, buf.length);
  assert.equal(r.sha256, crypto.createHash('sha256').update(buf).digest('hex'));
  assert.ok(!buf.includes('secret-policy-text'), 'plaintext must not appear in the backup');

  assert.throws(() => decryptBackup(buf, crypto.randomBytes(32)), /wrong MANDATEGRC_BACKUP_KEY/);
  const bad = Buffer.from(buf); bad[40] ^= 1;
  assert.throws(() => decryptBackup(bad, key), /damaged/);

  const restored = tmp();
  const tarBytes = decryptBackup(buf, key);
  assert.deepEqual(untar(tarBytes, restored).sort(), ['mandate.db', uploadName].sort());
  const db = new DatabaseSync(path.join(restored, 'mandate.db'), { readOnly: true });
  assert.equal(db.prepare('SELECT v FROM t').get().v, 'secret-policy-text');
  db.close();
  assert.deepEqual(fs.readFileSync(path.join(restored, uploadName)), Buffer.alloc(1500, 7));

  // The plaintext is a standard tar that the system tar can read too.
  const tarFile = path.join(tmp(), 'x.tar');
  fs.writeFileSync(tarFile, tarBytes);
  const listed = execFileSync('tar', ['tf', tarFile], { encoding: 'utf8' }).trim().split('\n').sort();
  assert.deepEqual(listed, ['mandate.db', uploadName].sort());
});

test('untar refuses paths that escape the target folder', () => {
  const h = Buffer.alloc(512);
  h.write('../evil.txt', 0); h.write('00000000001\0', 124); h.write('0', 156);
  assert.throws(() => untar(Buffer.concat([h, Buffer.alloc(512), Buffer.alloc(1024)]), tmp()), /unsafe path/);
});

test('upload, list and download against a signed S3 stand-in', async () => {
  const creds = { accessKeyId: 'AKTEST', secretAccessKey: 'sekret' };
  const objects = new Map();
  const seen = [];
  const srv = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    const url = `http://${req.headers.host}${req.url}`;
    // Recompute the signature from what arrived and compare.
    const auth = req.headers.authorization || '';
    const signedNames = auth.match(/SignedHeaders=([^,]+)/)[1].split(';').filter((n) => n !== 'host' && n !== 'x-amz-date' && n !== 'x-amz-content-sha256');
    const date = req.headers['x-amz-date'];
    const iso = `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6, 8)}T${date.slice(9, 11)}:${date.slice(11, 13)}:${date.slice(13, 15)}Z`;
    const expect = signV4({ method: req.method, url, headers: Object.fromEntries(signedNames.map((n) => [n, req.headers[n]])),
      payloadHash: req.headers['x-amz-content-sha256'], region: 'auto', ...creds, date: new Date(iso) });
    seen.push(req.method);
    if (expect.authorization !== auth) { res.writeHead(403); return res.end('<Error><Code>SignatureDoesNotMatch</Code></Error>'); }
    if (req.method === 'PUT') {
      assert.equal(crypto.createHash('sha256').update(body).digest('hex'), req.headers['x-amz-content-sha256']);
      objects.set(decodeURIComponent(new URL(url).pathname), body); res.writeHead(200); return res.end();
    }
    const u = new URL(url);
    if (u.searchParams.get('list-type') === '2') {
      const items = [...objects].map(([k, v]) => `<Contents><Key>${k.replace('/bkt/', '')}</Key><Size>${v.length}</Size><LastModified>2026-12-10T00:00:00Z</LastModified></Contents>`);
      res.writeHead(200); return res.end(`<ListBucketResult>${items.join('')}</ListBucketResult>`);
    }
    const o = objects.get(decodeURIComponent(u.pathname));
    res.writeHead(o ? 200 : 404); res.end(o || '<Error><Code>NoSuchKey</Code></Error>');
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const c = { endpoint: `http://127.0.0.1:${srv.address().port}`, bucket: 'bkt', region: 'auto', ...creds, key: crypto.randomBytes(32) };
    const { dir } = makeDataDir();
    const r = await runOffsiteBackup(dir, c);
    assert.match(r.key, /^mandategrc\/mandate-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d\.tar\.gz\.enc$/);
    assert.deepEqual(fs.readdirSync(path.join(dir, 'backups')), [], 'no local temporary file is left behind');
    const list = await listBackups(c);
    assert.equal(list.length, 1);
    assert.equal(list[0].key, r.key);
    const restored = tmp();
    untar(decryptBackup(await downloadBackup(c, r.key), c.key), restored);
    assert.ok(fs.existsSync(path.join(restored, 'mandate.db')));
    await assert.rejects(runOffsiteBackup(dir, { ...c, secretAccessKey: 'wrong' }), /PUT 403 SignatureDoesNotMatch/);
    assert.deepEqual(fs.readdirSync(path.join(dir, 'backups')), [], 'a failed upload leaves nothing behind');
  } finally {
    srv.close();
  }
});
