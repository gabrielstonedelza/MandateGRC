// MandateGRC — policy-first GRC workbench. Zero third-party dependencies.
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { matchRoute } from './src/api.js';
import { bootstrap } from './src/seed.js';
import {
  cookieName, sessionCookie, parseCookies, loadSession, securityHeaders, rateLimit, safeEqual, purgeExpiredSessions,
} from './src/security.js';
import { clientIp } from './src/net.js';
import { HttpError } from './src/util.js';
import { db, DATA_DIR } from './src/db.js';
import { offsiteConfig, runOffsiteBackup } from './src/offsite.js';
import { createAlerter, scrubPath } from './src/alerts.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(ROOT, 'public');
const PORT = Number(process.env.PORT || 4300);
const HOST = process.env.HOST || '127.0.0.1';
const TLS = process.env.TLS_CERT && process.env.TLS_KEY
  ? { cert: fs.readFileSync(process.env.TLS_CERT), key: fs.readFileSync(process.env.TLS_KEY) } : null;
const TRUST_PROXY = process.env.TRUST_PROXY === '1';
const PRODUCTION = process.env.NODE_ENV === 'production';
// The public URL (e.g. https://mandategrc.app). Passkeys are bound to it, so production must set it.
const ORIGIN = (process.env.MANDATEGRC_ORIGIN || process.env.MANDATE_ORIGIN || '').replace(/\/+$/, '');
if (PRODUCTION && !/^https:\/\/[a-z0-9.-]+(:\d+)?$/i.test(ORIGIN)) {
  console.error('\n  ✖ NODE_ENV=production requires MANDATEGRC_ORIGIN, the public https URL, e.g. MANDATEGRC_ORIGIN=https://mandategrc.app\n');
  process.exit(1);
}
// Encrypted off-site backups run inside the server once a day when the MANDATEGRC_BACKUP_* settings
// are present. A half-configured setup is refused at start-up rather than silently skipped.
let OFFSITE;
try { OFFSITE = offsiteConfig(); } catch (e) { console.error(`\n  ✖ ${e.message}\n`); process.exit(1); }
// Operator alerts (MANDATEGRC_ALERT_WEBHOOK): internal errors, crashes and failed backups.
let alerts;
try { alerts = createAlerter(); } catch (e) { console.error(`\n  ✖ ${e.message}\n`); process.exit(1); }
// Where in our code an error came from (file:line), without the message's data.
const ROOT_URL = pathToFileURL(ROOT + path.sep).href;
const origin = (e) => ((e?.stack || '').split('\n').find((l) => l.includes(ROOT_URL) || l.includes(ROOT + path.sep)) || '')
  .replace(ROOT_URL, '').replace(ROOT + path.sep, '').replace(/^\s*at\s+/, '').slice(0, 120);
// In production every request must arrive on the canonical host (see the redirect in handler()).
const CANONICAL_HOST = PRODUCTION && ORIGIN ? new URL(ORIGIN).host.toLowerCase() : '';
const MAX_BODY = 1024 * 1024;

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.ico': 'image/x-icon', '.json': 'application/json', '.txt': 'text/plain; charset=utf-8', '.woff2': 'font/woff2',
};

function send(res, status, body, headers = {}) {
  res.writeHead(status, headers);
  res.end(body);
}
function sendJson(res, status, obj) {
  send(res, status, JSON.stringify(obj), { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
}

function readBody(req, limit = MAX_BODY) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new HttpError(413, 'Request body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function handleApi(req, res, url, ip, secure) {
  const m = matchRoute(req.method, url.pathname);
  if (!m) throw new HttpError(404, 'Not found');
  if (m.methodMismatch) throw new HttpError(405, 'Method not allowed');
  const { route, params } = m;

  const general = rateLimit('api:' + ip, 600, 60_000);
  if (!general.ok) throw new HttpError(429, 'Too many requests');

  const isWrite = !['GET', 'HEAD'].includes(req.method);
  if (isWrite) {
    // Reject cross-site requests outright (defence in depth alongside SameSite=Strict + CSRF token).
    const origin = req.headers.origin;
    const expected = ORIGIN || `${secure ? 'https' : 'http'}://${req.headers.host}`;
    if (origin && origin !== expected) throw new HttpError(403, 'Cross-origin request blocked');
    // Requests with a body must send JSON. Body-less writes (e.g. DELETE) are still protected by the
    // Origin check above and the CSRF token below.
    const hasBody = Number(req.headers['content-length'] || 0) > 0 || !!req.headers['transfer-encoding'];
    if (hasBody && !/^application\/json\b/i.test(req.headers['content-type'] || '')) throw new HttpError(415, 'Content-Type must be application/json');
  }

  const token = parseCookies(req.headers.cookie)[cookieName(secure)];
  const ctx = {
    req, ip, secure, params, query: url.searchParams, token, body: {},
    setHeader: (k, v) => res.setHeader(k, v),
  };

  if (!route.opts.public) {
    const s = loadSession(token);
    if (!s) { const e = new HttpError(401, 'Your session has expired. Please sign in again.'); e.clearSession = true; e.code = 'session_expired'; throw e; }
    ctx.session = s;
    ctx.user = { id: s.user_id, username: s.username, name: s.name, role: s.role, org_id: s.org_id };
    ctx.actor = { user_id: s.user_id, username: s.username, org_id: s.org_id };
    if (isWrite && !safeEqual(req.headers['x-csrf-token'], s.csrf)) throw new HttpError(403, 'Invalid CSRF token');
    if (!route.roles.includes(s.role)) throw new HttpError(403, 'Your role does not permit this action.');
  }

  if (isWrite) {
    const raw = await readBody(req, m.route.opts?.maxBody || MAX_BODY);
    if (raw) {
      try { ctx.body = JSON.parse(raw); } catch { throw new HttpError(400, 'Malformed JSON'); }
      if (!ctx.body || typeof ctx.body !== 'object' || Array.isArray(ctx.body)) throw new HttpError(400, 'Body must be a JSON object');
    }
  }

  const result = await route.handler(ctx);
  if (result && result.__raw !== undefined) {
    return send(res, 200, result.__raw, {
      'Content-Type': result.contentType, 'Cache-Control': 'no-store',
      'Content-Disposition': `attachment; filename="${result.filename.replace(/[^\w.-]/g, '_')}"`,
    });
  }
  sendJson(res, 200, result ?? { ok: true });
}

function serveStatic(req, res, url) {
  if (!['GET', 'HEAD'].includes(req.method)) return send(res, 405, 'Method not allowed');
  let rel;
  try { rel = decodeURIComponent(url.pathname); } catch { return send(res, 400, 'Bad request'); }
  if (rel.includes('\0')) return send(res, 400, 'Bad request');
  let file = path.normalize(path.join(PUBLIC, rel));
  if (!file.startsWith(PUBLIC + path.sep) && file !== PUBLIC) return send(res, 403, 'Forbidden');
  let stat = null;
  try { stat = fs.statSync(file); } catch { /* fall through to SPA */ }
  if (!stat || stat.isDirectory()) {
    if (path.extname(rel)) return send(res, 404, 'Not found');
    file = path.join(PUBLIC, 'index.html');
  }
  const ext = path.extname(file);
  const headers = {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Cache-Control': ext === '.html' ? 'no-store' : 'no-cache',
  };
  res.writeHead(200, headers);
  if (req.method === 'HEAD') return res.end();
  fs.createReadStream(file).pipe(res);
}

async function handler(req, res) {
  const secure = !!TLS || ORIGIN.startsWith('https://') || (TRUST_PROXY && req.headers['x-forwarded-proto'] === 'https');
  // Rate-limit key: the proxy-set client address (IPv6 grouped by /64). See clientIp().
  const ip = clientIp(req, { trustProxy: TRUST_PROXY });
  for (const [k, v] of Object.entries(securityHeaders(secure))) res.setHeader(k, v);
  res.setHeader('X-Powered-By', '');
  res.removeHeader('X-Powered-By');
  let url;
  try { url = new URL(req.url, 'http://localhost'); } catch { return send(res, 400, 'Bad request'); }
  // Health check for the hosting platform (no auth, no personal data).
  if (url.pathname === '/healthz') {
    try { db.prepare('SELECT 1').get(); return sendJson(res, 200, { ok: true }); } catch { return sendJson(res, 503, { ok: false }); }
  }
  // One canonical address. Passkeys are bound to MANDATEGRC_ORIGIN, and writes from any other origin
  // are refused, so www., the platform's default hostname or a bare IP would look broken. Send them
  // to the real address instead (308 keeps the method).
  if (CANONICAL_HOST && String(req.headers.host || '').toLowerCase() !== CANONICAL_HOST) {
    return send(res, 308, '', { Location: ORIGIN + (url.pathname + url.search), 'Cache-Control': 'no-store' });
  }
  try {
    if (url.pathname.startsWith('/api/')) await handleApi(req, res, url, ip, secure);
    else serveStatic(req, res, url);
  } catch (e) {
    if (e instanceof HttpError) {
      // Only a missing or expired session clears the cookie. Other 401s (a passkey that failed to
      // verify while confirming an action) leave the valid session alone.
      if (e.clearSession) res.setHeader('Set-Cookie', sessionCookie('', secure, true));
      sendJson(res, e.status, { error: e.message, code: e.code, details: e.details });
    } else {
      const where = `${req.method} ${scrubPath(url.pathname)}`;
      console.error(`[${new Date().toISOString()}] ${where}`, e);
      alerts.alert(`500 ${where} ${origin(e)}`, `internal error on ${where}: ${e?.name || 'Error'} at ${origin(e) || 'unknown'}`);
      sendJson(res, 500, { error: 'Internal server error' });
    }
  }
}

const setup = await bootstrap();
setInterval(purgeExpiredSessions, 10 * 60_000).unref();

const BACKUP_EVERY_MS = 24 * 3600_000;
async function offsiteBackup() {
  try {
    const r = await runOffsiteBackup(DATA_DIR, OFFSITE);
    console.log(`[${new Date().toISOString()}] Off-site backup uploaded: ${r.key} (${(r.bytes / 1024).toFixed(0)} KB)`);
  } catch (e) {
    console.error(`[${new Date().toISOString()}] Off-site backup FAILED: ${e.message}`);
    await alerts.alert('backup', `off-site backup failed: ${e.message}`);
  }
}
if (OFFSITE) {
  // First run 10 minutes after start (so a crash loop doesn't upload every few seconds), then daily.
  setTimeout(() => { offsiteBackup(); setInterval(offsiteBackup, BACKUP_EVERY_MS).unref(); }, 10 * 60_000).unref();
} else if (PRODUCTION) {
  console.log('  Off-site backups are off (MANDATEGRC_BACKUP_* not set).');
}

const server = TLS ? https.createServer(TLS, handler) : http.createServer(handler);
server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    console.error(`\n  ✖ Port ${PORT} is already in use. MandateGRC (or another app) is probably already running.`);
    console.error(`    Open http://localhost:${PORT}, stop the other process (Ctrl+C in its terminal),`);
    console.error(`    or start on another port:  PORT=4301 npm start\n`);
  } else if (e.code === 'EACCES') {
    console.error(`\n  ✖ No permission to listen on port ${PORT}. Use a port above 1024, e.g. PORT=4300 npm start\n`);
  } else {
    console.error('\n  ✖ Server failed to start:', e.message, '\n');
  }
  process.exit(1);
});
server.headersTimeout = 20_000;
server.requestTimeout = 30_000;
// Graceful shutdown: finish in-flight requests, then close the database cleanly (checkpoints the WAL).
let stopping = false;
function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  console.log(`\n  ${signal} received, shutting down…`);
  server.close(() => { try { db.close(); } catch { /* already closed */ } process.exit(0); });
  setTimeout(() => process.exit(0), 10_000).unref();
}
// A crash is logged and reported, then the process exits so the platform restarts it cleanly.
async function crash(kind, e) {
  console.error(`[${new Date().toISOString()}] ${kind}`, e);
  await alerts.alert(`crash ${origin(e)}`, `server crashed (${kind}): ${e?.name || 'Error'} at ${origin(e) || 'unknown'}. It will restart.`);
  process.exit(1);
}
process.on('uncaughtException', (e) => crash('uncaught exception', e));
process.on('unhandledRejection', (e) => crash('unhandled rejection', e));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

server.listen(PORT, HOST, () => {
  // Passkeys require a domain name (WebAuthn forbids IP addresses), so local use is via "localhost".
  const url = ORIGIN || `${TLS ? 'https' : 'http'}://${['0.0.0.0', '127.0.0.1', '::', '::1'].includes(HOST) ? 'localhost' : HOST}:${PORT}`;
  console.log(`\n  ▣ MandateGRC is running at ${url}\n`);
  if (setup?.legacyBackup) {
    console.log('  Upgraded to multi-workspace storage. The previous single-workspace database was kept as:');
    console.log(`  ${setup.legacyBackup}\n`);
  }
  console.log(`  Open ${url} and click "Get started" to create your workspace.\n`);
});
