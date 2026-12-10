// Encrypted off-site backups to any S3-compatible bucket (Cloudflare R2, Backblaze B2, AWS S3…).
//
// One backup = a consistent copy of the database plus the uploaded files, packed as a standard
// tar.gz and encrypted with AES-256-GCM before it leaves the machine. The bucket provider only ever
// sees ciphertext. The encryption key lives in MANDATEGRC_BACKUP_KEY and never in the bucket.
//
// File format: "MGRCBAK1" (8 bytes) | IV (12 bytes) | ciphertext | GCM tag (16 bytes).
// After decrypting, the plaintext is an ordinary .tar.gz (`tar xzf` opens it).
//
// This module deliberately does not import db.js, so tools and tests can use it without
// opening the live database.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { pipeline } from 'node:stream/promises';
import { Readable, Transform } from 'node:stream';

const MAGIC = Buffer.from('MGRCBAK1');
const IV_LEN = 12;
const TAG_LEN = 16;
export const BACKUP_PREFIX = 'mandategrc/';

// ---------- configuration ----------

export function offsiteConfig(env = process.env) {
  const c = {
    endpoint: (env.MANDATEGRC_BACKUP_S3_ENDPOINT || '').replace(/\/+$/, ''),
    bucket: env.MANDATEGRC_BACKUP_S3_BUCKET || '',
    region: env.MANDATEGRC_BACKUP_S3_REGION || 'auto',
    accessKeyId: env.MANDATEGRC_BACKUP_S3_ACCESS_KEY_ID || '',
    secretAccessKey: env.MANDATEGRC_BACKUP_S3_SECRET_ACCESS_KEY || '',
    keyB64: env.MANDATEGRC_BACKUP_KEY || '',
  };
  const set = Object.entries(c).filter(([k, v]) => k !== 'region' && v).map(([k]) => k);
  if (set.length === 0) return null; // not configured: off-site backups are off
  const missing = ['endpoint', 'bucket', 'accessKeyId', 'secretAccessKey', 'keyB64'].filter((k) => !c[k]);
  if (missing.length) throw new Error(`Off-site backup is partly configured; missing: ${missing.map(envName).join(', ')}`);
  if (!/^https:\/\//.test(c.endpoint)) throw new Error('MANDATEGRC_BACKUP_S3_ENDPOINT must be an https:// URL');
  c.key = parseKey(c.keyB64);
  delete c.keyB64;
  return c;
}
const envName = (k) => ({
  endpoint: 'MANDATEGRC_BACKUP_S3_ENDPOINT', bucket: 'MANDATEGRC_BACKUP_S3_BUCKET',
  accessKeyId: 'MANDATEGRC_BACKUP_S3_ACCESS_KEY_ID', secretAccessKey: 'MANDATEGRC_BACKUP_S3_SECRET_ACCESS_KEY',
  keyB64: 'MANDATEGRC_BACKUP_KEY',
})[k];

export function parseKey(b64) {
  const key = Buffer.from(String(b64).trim(), 'base64');
  if (key.length !== 32) throw new Error('MANDATEGRC_BACKUP_KEY must be 32 random bytes, base64-encoded (see DEPLOY.md)');
  return key;
}

// ---------- tar (ustar) ----------

function tarHeader(name, size, mtime) {
  let prefix = '';
  if (Buffer.byteLength(name) > 100) {
    const cut = name.lastIndexOf('/', 154);
    if (cut <= 0 || Buffer.byteLength(name.slice(cut + 1)) > 100) throw new Error(`Path too long for tar: ${name}`);
    prefix = name.slice(0, cut); name = name.slice(cut + 1);
  }
  const h = Buffer.alloc(512);
  const put = (s, off, len) => h.write(s, off, len, 'utf8');
  const oct = (n, off, len) => put(n.toString(8).padStart(len - 1, '0') + '\0', off, len);
  put(name, 0, 100);
  oct(0o600, 100, 8); oct(0, 108, 8); oct(0, 116, 8);
  oct(size, 124, 12); oct(Math.floor(mtime / 1000), 136, 12);
  h.fill(' ', 148, 156);
  put('0', 156, 1);
  put('ustar\0', 257, 6); put('00', 263, 2);
  put(prefix, 345, 155);
  let sum = 0; for (const b of h) sum += b;
  put(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8);
  return h;
}

async function* tarEntries(files) {
  for (const { name, file } of files) {
    const st = fs.statSync(file);
    yield tarHeader(name, st.size, st.mtimeMs);
    for await (const chunk of fs.createReadStream(file)) yield chunk;
    const pad = (512 - (st.size % 512)) % 512;
    if (pad) yield Buffer.alloc(pad);
  }
  yield Buffer.alloc(1024); // end-of-archive marker
}

// Extracts a tar stream into dir. Only plain files; refuses anything that would escape dir.
export function untar(buf, dir) {
  const out = [];
  let off = 0;
  const root = path.resolve(dir);
  while (off + 512 <= buf.length) {
    const h = buf.subarray(off, off + 512);
    if (h.every((b) => b === 0)) break;
    const str = (a, b) => h.subarray(a, b).toString('utf8').replace(/\0.*$/s, '');
    const name = [str(345, 500), str(0, 100)].filter(Boolean).join('/');
    const size = parseInt(str(124, 136).trim() || '0', 8);
    const type = str(156, 157) || '0';
    off += 512;
    if (type === '0') {
      const dest = path.resolve(root, name);
      if (!dest.startsWith(root + path.sep)) throw new Error(`Refusing unsafe path in backup: ${name}`);
      fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
      fs.writeFileSync(dest, buf.subarray(off, off + size), { mode: 0o600 });
      out.push(name);
    }
    off += Math.ceil(size / 512) * 512;
  }
  return out;
}

// ---------- archive ----------

// Writes an encrypted backup of dataDir to outFile. Returns { bytes, sha256 } of the encrypted file.
export async function createEncryptedBackup(dataDir, outFile, key) {
  const work = fs.mkdtempSync(path.join(path.dirname(outFile), '.backup-'));
  try {
    const dbCopy = path.join(work, 'mandate.db');
    const db = new DatabaseSync(path.join(dataDir, 'mandate.db'), { readOnly: true });
    try { db.exec(`VACUUM INTO '${dbCopy.replace(/'/g, "''")}'`); } finally { db.close(); }

    const files = [{ name: 'mandate.db', file: dbCopy }];
    const uploads = path.join(dataDir, 'uploads');
    const walk = (d, rel) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        const p = path.join(d, e.name), r = `${rel}/${e.name}`;
        if (e.isDirectory()) walk(p, r); else if (e.isFile()) files.push({ name: r, file: p });
      }
    };
    if (fs.existsSync(uploads)) walk(uploads, 'uploads');

    const iv = crypto.randomBytes(IV_LEN);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(MAGIC);
    const hash = crypto.createHash('sha256');
    let bytes = 0;
    const out = fs.createWriteStream(outFile, { mode: 0o600 });
    const write = (b) => { hash.update(b); bytes += b.length; return b; };
    const tap = new Transform({ transform(c, _e, cb) { cb(null, write(c)); } });
    tap.push(write(Buffer.concat([MAGIC, iv])));
    await pipeline(Readable.from(tarEntries(files)), zlib.createGzip({ level: 9 }), cipher, tap, out, { end: false });
    out.end(write(cipher.getAuthTag()));
    await new Promise((res, rej) => { out.on('finish', res); out.on('error', rej); });
    return { bytes, sha256: hash.digest('hex'), files: files.length };
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

// Decrypts an encrypted backup buffer and returns the tar bytes. Throws if the key is wrong or
// the file was altered.
export function decryptBackup(buf, key) {
  if (buf.length < MAGIC.length + IV_LEN + TAG_LEN || !buf.subarray(0, MAGIC.length).equals(MAGIC)) {
    throw new Error('Not a MandateGRC backup file');
  }
  const iv = buf.subarray(MAGIC.length, MAGIC.length + IV_LEN);
  const tag = buf.subarray(buf.length - TAG_LEN);
  const d = crypto.createDecipheriv('aes-256-gcm', key, iv);
  d.setAAD(MAGIC);
  d.setAuthTag(tag);
  let gz;
  try { gz = Buffer.concat([d.update(buf.subarray(MAGIC.length + IV_LEN, buf.length - TAG_LEN)), d.final()]); }
  catch { throw new Error('Could not decrypt the backup: wrong MANDATEGRC_BACKUP_KEY, or the file is damaged'); }
  return zlib.gunzipSync(gz);
}

// ---------- S3 (AWS Signature Version 4) ----------

const sha256hex = (d) => crypto.createHash('sha256').update(d).digest('hex');
const hmac = (k, d) => crypto.createHmac('sha256', k).update(d).digest();
const uriEncode = (s, slash = true) => encodeURIComponent(s)
  .replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase())
  .replace(slash ? /%2F/g : /(?!)/g, '/');

// Returns the headers to send, including Authorization. `query` is an object of query params.
export function signV4({ method, url, headers = {}, payloadHash, region, service = 's3', accessKeyId, secretAccessKey, date = new Date() }) {
  const u = new URL(url);
  const amzDate = date.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const day = amzDate.slice(0, 8);
  const h = { ...Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v).trim()])), host: u.host, 'x-amz-date': amzDate };
  if (service === 's3') h['x-amz-content-sha256'] = payloadHash;
  const names = Object.keys(h).sort();
  const query = [...u.searchParams].map(([k, v]) => [uriEncode(k, false), uriEncode(v, false)])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join('&');
  const canonical = [method, uriEncode(decodeURIComponent(u.pathname)) || '/', query,
    names.map((n) => `${n}:${h[n]}\n`).join(''), names.join(';'), payloadHash].join('\n');
  const scope = `${day}/${region}/${service}/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256hex(canonical)].join('\n');
  let k = hmac('AWS4' + secretAccessKey, day);
  for (const p of [region, service, 'aws4_request']) k = hmac(k, p);
  const signature = crypto.createHmac('sha256', k).update(toSign).digest('hex');
  h.authorization = `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${names.join(';')}, Signature=${signature}`;
  delete h.host; // fetch sets it
  return h;
}

const objectUrl = (c, key = '') => `${c.endpoint}/${c.bucket}/${key.split('/').map((p) => uriEncode(p)).join('/')}`;

async function s3(c, method, url, { body, payloadHash = sha256hex(''), headers = {} } = {}) {
  const signed = signV4({ method, url, headers, payloadHash, region: c.region, accessKeyId: c.accessKeyId, secretAccessKey: c.secretAccessKey });
  const res = await fetch(url, { method, headers: signed, body, duplex: body ? 'half' : undefined, signal: AbortSignal.timeout(10 * 60_000) });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    const code = (text.match(/<Code>([^<]+)<\/Code>/) || [])[1] || '';
    throw new Error(`Bucket request failed: ${method} ${res.status}${code ? ' ' + code : ''}`);
  }
  return res;
}

export async function uploadBackup(c, file, key, sha256) {
  const size = fs.statSync(file).size;
  await s3(c, 'PUT', objectUrl(c, key), {
    body: Readable.toWeb(fs.createReadStream(file)), payloadHash: sha256,
    headers: { 'content-length': size, 'content-type': 'application/octet-stream' },
  });
}

export async function listBackups(c) {
  const keys = [];
  let token = '';
  do {
    const u = new URL(objectUrl(c));
    u.searchParams.set('list-type', '2');
    u.searchParams.set('prefix', BACKUP_PREFIX);
    if (token) u.searchParams.set('continuation-token', token);
    const xml = await (await s3(c, 'GET', u.toString())).text();
    for (const m of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
      const get = (t) => (m[1].match(new RegExp(`<${t}>([^<]*)</${t}>`)) || [])[1];
      keys.push({ key: get('Key'), size: Number(get('Size')), lastModified: get('LastModified') });
    }
    token = (xml.match(/<NextContinuationToken>([^<]+)<\/NextContinuationToken>/) || [])[1] || '';
  } while (token);
  return keys.sort((a, b) => a.key.localeCompare(b.key));
}

export async function downloadBackup(c, key) {
  return Buffer.from(await (await s3(c, 'GET', objectUrl(c, key))).arrayBuffer());
}

export const backupKeyName = (date = new Date()) =>
  `${BACKUP_PREFIX}mandate-${date.toISOString().replace(/[:.]/g, '-').slice(0, 19)}.tar.gz.enc`;

// Full run: archive, encrypt, upload, remove the local temporary file.
export async function runOffsiteBackup(dataDir, c) {
  const tmpDir = path.join(dataDir, 'backups');
  fs.mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
  const key = backupKeyName();
  const tmp = path.join(tmpDir, path.basename(key) + '.partial');
  try {
    const { bytes, sha256, files } = await createEncryptedBackup(dataDir, tmp, c.key);
    await uploadBackup(c, tmp, key, sha256);
    return { key, bytes, files };
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}
