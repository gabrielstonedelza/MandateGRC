# Deploying MandateGRC to mandategrc.app

## 1. Requirements

| Requirement | Detail |
|---|---|
| Runtime | **Node.js 22.13+** (built-in `node:sqlite`), or **Docker** using the included `Dockerfile` (Node 22, runs as non-root). No `npm install`: there are zero dependencies. |
| Machine | 1 shared vCPU and **512 MB RAM** is plenty to start. |
| Persistent disk | **1 GB volume** mounted at `/data`. The SQLite database lives there and must survive restarts and redeploys. |
| HTTPS | **Mandatory.** Passkeys only work over HTTPS (or localhost), and `.app` domains are HSTS-preloaded, so browsers refuse plain HTTP. |
| Domain | `mandategrc.app` registered (Namecheap), with access to its DNS settings. |
| Instances | **Exactly one** running instance. SQLite, sign-in challenges and rate limits are local to the process. Don't enable autoscaling or multiple machines. |
| Email forwarding | `privacy@`, `legal@` and `security@mandategrc.app` are published on the legal and security pages. Forward them to your inbox (Namecheap's free email forwarding works). |

### Environment variables

| Variable | Production value | Why |
|---|---|---|
| `NODE_ENV` | `production` | Enables production checks. The server refuses to start without `MANDATEGRC_ORIGIN`. |
| `MANDATEGRC_ORIGIN` | `https://mandategrc.app` | Passkeys are bound to this domain, and it's used for origin checks and Secure cookies. **Never change it after users register**, or their passkeys stop working. |
| `TRUST_PROXY` | `1` | The platform's proxy terminates HTTPS. Only the proxy-appended client IP is trusted for rate limiting. |
| `HOST` / `PORT` | `0.0.0.0` / `8080` | Listen inside the container. |
| `MANDATEGRC_DATA_DIR` | `/data` | Where the database is stored (the mounted volume). |
| `MANDATEGRC_SIGNUP` | `open` (default) or `closed` | `closed` pauses new workspaces. Invites, one-time and recovery codes keep working. Create your own workspace before closing it. |
| `MANDATEGRC_SIGNUPS_PER_HOUR` / `MANDATEGRC_SIGNUPS_PER_DAY` | `20` / `100` (defaults) | Caps on successful new workspaces across all visitors, so a script cannot fill the disk. Failed attempts don't count. |
| `MANDATEGRC_ALERT_WEBHOOK` | see [Alerts and uptime](#alerts-and-uptime) | Where to send a short message when the server errors, crashes or a backup fails. Secret. |
| `MANDATEGRC_BACKUP_*` | see [Off-site backups](#off-site-backups) | Daily encrypted backup to an S3-compatible bucket. Set as **secrets**, never in fly.toml or the repo. |

The Docker image already sets everything except `MANDATEGRC_ORIGIN`.

### Where not to deploy

Vercel, Netlify, Cloudflare Pages/Workers, Heroku's free tier, or any serverless or "functions" platform. They have no persistent disk and run many short-lived instances, which would lose data and break sign-in.

---

## 2. Option A (recommended): Fly.io

This is the simplest managed option. It deploys the Dockerfile, provides a persistent volume and daily snapshots, and handles HTTPS certificates automatically. It costs a few dollars a month for one small machine plus a 1 GB volume; check fly.io/pricing for current rates.

```bash
# one-time
brew install flyctl
fly auth signup            # or: fly auth login
fly launch --no-deploy --copy-config --name mandategrc   # uses fly.toml; change primary_region if you like
fly volumes create mandategrc_data --size 1 --region lhr # same region as primary_region
fly deploy
fly certs add mandategrc.app
fly certs add www.mandategrc.app
```

`fly certs add` prints the DNS records to create. In **Namecheap → Domain List → Manage → Advanced DNS**, add them:

| Type | Host | Value |
|---|---|---|
| A | `@` | the IPv4 address Fly shows |
| AAAA | `@` | the IPv6 address Fly shows |
| CNAME | `www` | `mandategrc.fly.dev` |

Then run `fly certs show mandategrc.app` until the certificate is issued, usually within minutes. Open https://mandategrc.app.

**Updates:** `git pull` (or edit), then `fly deploy`. There is a brief restart; data stays on the volume.

**Backups:** Fly snapshots volumes daily, but snapshots live with Fly. Set up [off-site backups](#off-site-backups) too.

---

## 3. Option B: your own VPS with Docker + Caddy

Any Linux VPS works: Hetzner CX22, DigitalOcean, Linode or AWS Lightsail. This gives full control and data stays on a server you own. Caddy obtains and renews HTTPS certificates automatically.

```bash
# on the server (Ubuntu 24.04), as a sudo user
curl -fsSL https://get.docker.com | sh
git clone <your repo url> mandategrc && cd mandategrc
docker compose up -d --build
```

In Namecheap Advanced DNS, point `@` (A record) at the server's IPv4 address, and AAAA at its IPv6 if it has one. Point `www` (CNAME) at `mandategrc.app`. Open ports **80 and 443** in the server firewall.

**Updates:** `git pull && docker compose up -d --build`

**Backups:** a daily cron job, plus copying the files somewhere off the server:

```bash
0 3 * * * cd ~/mandategrc && docker compose exec -T app node --disable-warning=ExperimentalWarning tools/backup.mjs
```

---

## 4. Option C: Railway or Render

Both deploy the Dockerfile directly from GitHub. Attach a **persistent volume/disk at `/data`**: Render requires a paid instance for disks. Set `MANDATEGRC_ORIGIN=https://mandategrc.app`, keep a single instance, and add the custom domain in their dashboard (they show the DNS records to add at Namecheap).

---

## Off-site backups

The server uploads one encrypted backup a day (first run 10 minutes after start). Each backup holds a consistent copy of the database plus uploaded vendor reports, packed as `.tar.gz` and encrypted with AES-256-GCM **before** it leaves the server. The bucket provider only sees ciphertext.

Any S3-compatible bucket works. Two cheap options with a free tier that covers this size:

| | Cloudflare R2 | Backblaze B2 |
|---|---|---|
| Endpoint | `https://<account-id>.r2.cloudflarestorage.com` | `https://s3.<region>.backblazeb2.com` (shown on the bucket page) |
| Region | `auto` | the region in the endpoint, e.g. `eu-central-003` |
| Key to create | R2 API token, **Object Read & Write**, limited to this one bucket | Application key, limited to this one bucket |
| Old backups | Bucket → Settings → Object lifecycle rule: delete after 30 days | Bucket → Lifecycle settings: keep only the last version, delete hidden files after 30 days |

1. Create a **private** bucket (e.g. `mandategrc-backups`), a key limited to it, and the 30-day lifecycle rule.
2. Generate the encryption key on your own computer and **save it in your password manager**. Without it the backups cannot be read, by you or anyone else:

   ```bash
   node tools/offsite.mjs keygen
   ```
3. Set the secrets (Fly shown; for Docker put them in an `.env` file next to `docker-compose.yml` that is not committed):

   ```bash
   fly secrets set MANDATEGRC_BACKUP_S3_ENDPOINT=https://… MANDATEGRC_BACKUP_S3_REGION=auto \
     MANDATEGRC_BACKUP_S3_BUCKET=mandategrc-backups MANDATEGRC_BACKUP_S3_ACCESS_KEY_ID=… \
     MANDATEGRC_BACKUP_S3_SECRET_ACCESS_KEY=… MANDATEGRC_BACKUP_KEY=…
   ```
   If only some of them are set, the server refuses to start and names what is missing.
4. Take one now and check it arrived: `fly ssh console -C "node tools/offsite.mjs backup"`, then `… list`.
5. **Test a restore** on your own computer (with the same variables in your shell). It unpacks into an empty folder and never touches a live database:

   ```bash
   node tools/offsite.mjs restore latest ./restore-test
   MANDATEGRC_DATA_DIR=./restore-test PORT=4310 npm start   # look around at http://localhost:4310
   ```
   Sign-in won't work on that copy (passkeys are bound to mandategrc.app), but `node tools/migrate.mjs status` and the file sizes confirm it's intact. To restore production: stop the app, copy `mandate.db` and `uploads/` into the data volume, start it again.

`npm run backup` still writes a local, unencrypted snapshot into `data/backups/` for quick copies on the same machine.

## Alerts and uptime

**Alerts from the server.** Set `MANDATEGRC_ALERT_WEBHOOK` to an https URL and the server posts a one-line message when it returns an internal error (500), crashes, or an off-site backup fails. Each kind of problem alerts at most once an hour, and at most 20 an hour in total. Messages say only what failed and where in the code (`internal error on POST /api/policies/:id: TypeError at handler (src/policies.js:88:3)`): no user names, workspace names, record ids, cookies or request bodies.

The simplest receiver is the free **ntfy** phone app: install it, subscribe to a long random topic name, and use `https://ntfy.sh/<that-topic>`. Anyone who knows the topic can read it, so make it unguessable (`node -e "console.log(crypto.randomUUID())"`). Slack and Discord incoming-webhook URLs also work.

```bash
fly secrets set MANDATEGRC_ALERT_WEBHOOK=https://ntfy.sh/<your-random-topic>
```

**Uptime from outside.** The server can't report that it is down, so add a free external check (UptimeRobot, Better Stack or Fly's own) on `https://mandategrc.app/healthz` every 1–5 minutes, alerting by email or the same phone app. `/healthz` needs no sign-in, returns only `{"ok":true}` and checks the database is readable. This adds no script to the site: the monitor calls the server, visitors are never involved.

## 5. Launch checklist

- [ ] `MANDATEGRC_ORIGIN=https://mandategrc.app` is set, and https://mandategrc.app/healthz returns `{"ok":true}`.
- [ ] Create your own workspace through **Get started**, and add a **second passkey** (phone or security key) under My account.
- [ ] Test sign-in on Safari (Mac/iPhone), Chrome and a phone.
- [ ] `privacy@`, `legal@` and `security@mandategrc.app` forward to an inbox you read.
- [ ] Renew the `Expires` date in `public/.well-known/security.txt` before 2027-12-10.
- [ ] Have a lawyer review the Privacy Policy and Terms (add the governing-law clause for your jurisdiction).
- [ ] `MANDATEGRC_ALERT_WEBHOOK` is set and an external uptime check watches `/healthz`.
- [ ] Off-site backups are set up, the key is in your password manager, and you have restored one once.
- [ ] Check the hosting provider's own logging policy matches what the privacy page says.

## 6. Running it locally (development)

```bash
npm start            # http://localhost:4300
npm run backup       # snapshot data/mandate.db into data/backups/
npm run docs:screenshots   # regenerate the documentation images (needs Google Chrome)
```
