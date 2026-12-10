// Client addresses for rate limiting. Pure: no database, so tests can import it safely.

// ---------- Client address (used only as a rate-limit key; never stored) ----------
// Behind a proxy, trust only what the proxy itself sets. Fly-Client-IP is trusted only when the
// app is actually running on Fly (FLY_APP_NAME is set by the platform): elsewhere, such as behind
// Caddy, a client could send that header itself to dodge rate limits.
export function clientIp(req, { trustProxy = false, onFly = !!process.env.FLY_APP_NAME } = {}) {
  let ip = '';
  if (trustProxy) {
    if (onFly) ip = String(req.headers['fly-client-ip'] || '').trim();
    if (!ip) {
      // The last X-Forwarded-For entry is the one our proxy appended; earlier ones are client-supplied.
      const fwd = String(req.headers['x-forwarded-for'] || '').split(',').map((x) => x.trim()).filter(Boolean);
      ip = fwd[fwd.length - 1] || '';
    }
  }
  return rateKey(ip || req.socket?.remoteAddress || 'unknown');
}

// IPv4 as is; IPv6 by its /64 network, since one subscriber is usually given a whole /64 and could
// otherwise rotate through billions of addresses to reset every limit.
export function rateKey(ip) {
  let s = String(ip).trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/%.*$/, '');
  const mapped = s.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return mapped[1];
  if (!s.includes(':')) return s;
  const [head, tail = ''] = s.split('::');
  const h = head ? head.split(':') : [];
  const t = s.includes('::') && tail ? tail.split(':') : [];
  const groups = s.includes('::') ? [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t] : h;
  return groups.slice(0, 4).map((g) => (parseInt(g, 16) || 0).toString(16)).join(':') + '::/64';
}
