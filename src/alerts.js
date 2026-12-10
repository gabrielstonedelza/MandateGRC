// Operator alerts: a short message to a webhook you choose (ntfy, Slack, Discord, or anything that
// accepts a POST) when the server hits an internal error, crashes, or a backup fails.
//
// Alerts never contain request bodies, cookies, user names, workspace names or record ids: only
// what failed and where in the code, so they are safe to send to a phone. Set
// MANDATEGRC_ALERT_WEBHOOK to turn them on. No webhook means alerts are only written to the log.
//
// This module does not import db.js.

const HOUR = 3600_000;

// Replaces anything id-like in a path, so logs and alerts never carry record or workspace ids.
export const scrubPath = (p) => String(p || '').split('?')[0]
  .split('/').map((seg) => (/^\d+$|^(?=.*\d)[A-Za-z0-9_-]{8,}$/.test(seg) ? ':id' : seg)).join('/').slice(0, 120);

export function createAlerter({ webhook = process.env.MANDATEGRC_ALERT_WEBHOOK || '', app = 'MandateGRC', fetchImpl = globalThis.fetch, now = Date.now, perHour = 20 } = {}) {
  const lastByKey = new Map();
  let sent = [];
  let url = null;
  if (webhook) {
    try { url = new URL(webhook); } catch { throw new Error('MANDATEGRC_ALERT_WEBHOOK is not a valid URL'); }
    if (url.protocol !== 'https:') throw new Error('MANDATEGRC_ALERT_WEBHOOK must be an https:// URL');
  }

  function body(text) {
    const h = url.hostname;
    if (/(^|\.)discord(app)?\.com$/.test(h)) return { type: 'application/json', data: JSON.stringify({ content: text }) };
    if (/(^|\.)slack\.com$/.test(h)) return { type: 'application/json', data: JSON.stringify({ text }) };
    return { type: 'text/plain; charset=utf-8', data: text }; // ntfy.sh and generic receivers
  }

  // key groups repeats: the same problem alerts at most once an hour. Returns true if sent.
  async function alert(key, message) {
    const t = now();
    const line = `${app}: ${message}`;
    if (!url) return false;
    if (t - (lastByKey.get(key) ?? -Infinity) < HOUR) return false;
    sent = sent.filter((s) => t - s < HOUR);
    if (sent.length >= perHour) return false;
    lastByKey.set(key, t);
    sent.push(t);
    const { type, data } = body(line);
    try {
      const res = await fetchImpl(url, { method: 'POST', headers: { 'Content-Type': type }, body: data, signal: AbortSignal.timeout(10_000) });
      if (!res.ok) console.error(`[alerts] webhook answered ${res.status}`);
      return res.ok;
    } catch (e) {
      console.error(`[alerts] webhook failed: ${e.name}`);
      return false;
    }
  }
  return { alert, enabled: !!url };
}
