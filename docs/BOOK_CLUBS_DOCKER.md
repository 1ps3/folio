# Folio Book Clubs Hub — Self-Hosted Docker Deployment Guide

Run a lightweight, self-hosted Book Clubs Hub for your friends and reading groups—using the same ~100 MB Alpine image as Folio—with zero external database servers, spoiler-safe reading discussions, live Server-Sent Events (SSE), reading polls, shared physical/digital copy tracking, and optional Sign in with Apple & Google.

---

## 1. Why Folio's Built-In Hub Instead of Self-Hosted Supabase?

Running Book Clubs inside a dedicated `FOLIO_MODE=clubs` container gives you a single-binary-feel stack with a fraction of the memory, operational surface, and maintenance burden of a self-hosted Supabase deployment:

| Aspect | Folio Book Clubs Hub (`FOLIO_MODE=clubs`) | Self-Hosted Supabase Stack |
| --- | --- | --- |
| **Containers** | **1** (`folio-clubs`), or **2** with optional Caddy TLS | **~12** (Postgres, Kong, GoTrue, PostgREST, Realtime, Storage, Meta, Studio, Vector, Analytics, etc.) |
| **Image & RAM footprint** | **~100 MB** `node:24-alpine` image, ~50–80 MB RAM idle | Several GB of images, 2–4 GB RAM minimum |
| **Database** | Built-in Node `node:sqlite` (WAL mode) in one volume | External PostgreSQL + migrations + connection pooler |
| **Auth & OIDC** | Local/invite-code profiles out of the box; optional Apple & Google OIDC verified directly with `node:crypto` against official JWKS | GoTrue service + SMTP + JWT secrets + Kong routes |
| **Realtime updates** | Native SSE (`/api/clubs/:id/events`) with server-side per-reader spoiler redaction | Elixir Realtime cluster + RLS policies |
| **Privacy isolation** | Zero personal EPUBs, zero watch/ingest mounts, personal `/api/books*` & `/opds` return `404` | Separate stack required anyway |
| **Monthly VPS cost** | Runs comfortably on a **$4–$5/mo** 512 MB–1 GB VPS or an existing Raspberry Pi / NAS | Requires a $20+/mo 4 GB VPS |

### What `FOLIO_MODE=clubs` isolates

When `FOLIO_MODE=clubs` is set:

- **Only club routes are mounted:** `/api/health`, `/api/clubs/auth/*`, `/api/clubs/profile`, `/api/clubs/*`, and static frontend assets (`dist/`).
- **All personal library routes return `404`:** `/api/books*`, `/api/shelves*`, `/api/directories*`, `/api/search*`, `/api/tbr*`, `/api/queue`, `/api/acquire`, `/api/settings*`, `/api/isbn/*`, `/opds*`, and `/data/covers/*` are never registered.
- **No personal files or passwords on the hub:** `folio-clubs` mounts only a dedicated `folio-clubs-data:/data` volume (containing `folio.db` + WAL files)—no `/watch`, no `/cwa-ingest`, no `FOLIO_PASSWORD`, and no SMTP credentials.
- **Zero-friction start, clean upgrade path:** Anyone with an invite code (`XXXX-XXXX`) can join immediately using a local display-name profile, and you can turn on Sign in with Apple and/or Sign in with Google at any time by adding Client IDs to `.env`.

---

## 2. One-Command Quickstarts

### Option A: Alongside Your Personal Folio (Home Server / NAS)

Keep your personal library + Calibre-Web-Automated on port `3000` (with `./data`) and spin up an isolated Book Clubs Hub on port `3001` (with its own `folio-clubs-data` volume):

```bash
git clone https://github.com/1ps3/folio.git
cd folio
cp .env.example .env
docker compose --profile clubs up -d --build
```

To start or rebuild **only** the `folio-clubs` container without restarting your personal Folio:

```bash
docker compose --profile clubs up -d --build folio-clubs
```

Verify the hub is healthy and in clubs-only mode:

```bash
curl -s http://127.0.0.1:3001/api/health
```

> **Loopback-by-default security:** `folio-clubs` binds to `127.0.0.1` by default (`FOLIO_CLUBS_BIND=127.0.0.1`) so Caddy, Tailscale Serve/Funnel, and Cloudflare Tunnel can reach it while Docker's firewall rules never expose plaintext HTTP directly to the internet. If you intentionally want direct LAN access (`http://<lan-ip>:3001`) with **no** reverse proxy, set both `FOLIO_CLUBS_BIND=0.0.0.0` and `FOLIO_CLUBS_TRUST_PROXY=false` in `.env`.

### Option B: Standalone Book Clubs Hub on a $5 VPS

Deploy **only** the Book Clubs Hub with `docker-compose.clubs.yml` (no personal Folio, no Calibre-Web-Automated):

```bash
git clone https://github.com/1ps3/folio.git
cd folio
cp .env.example .env
docker compose -f docker-compose.clubs.yml up -d --build
```

> **Low-RAM VPS tip (512 MB–1 GB):** To skip running `vite build` on the VPS, replace `build: .` in `docker-compose.clubs.yml` with `image: ghcr.io/1ps3/folio:latest` and run `docker compose -f docker-compose.clubs.yml up -d`.

Verify health (`docker-compose.clubs.yml` defaults to `127.0.0.1:3000` when `FOLIO_CLUBS_PORT` is unset):

```bash
curl -s http://127.0.0.1:3000/api/health
```

### Option C: All-in-One Single Container (`FOLIO_MODE=all`, Default)

Folio's default mode (`FOLIO_MODE=all`, `FOLIO_CLUBS_ENABLED=true`) already includes Book Clubs inside your main `folio` container on port `3000`:

```bash
docker compose up -d --build
```

- Best for a private household where everyone already shares the same Folio server.
- Note that if `FOLIO_PASSWORD` is set on the all-in-one container, HTTP Basic Auth gates the entire server. To invite external friends without sharing your personal library password or EPUBs, use **Option A** or **Option B** (`FOLIO_MODE=clubs`).
- To turn Book Clubs off completely in `FOLIO_MODE=all`, set `FOLIO_CLUBS_ENABLED=false` in `.env`.

---

## 3. HTTPS Setup (Pick One)

Use HTTPS whenever members connect over the internet—it protects bearer tokens, enables `Secure` session cookies, and is required for Sign in with Apple / Google on the web.

### Option 1: Caddy Automatic Let's Encrypt TLS (Built-In Sidecar)

1. Point a DNS `A` (and optional `AAAA`) record for your subdomain (for example `clubs.yourdomain.com`) to your server's public IP.
2. Open TCP ports `80` and `443` (plus UDP `443` for HTTP/3) on your firewall (`folio-clubs` is already bound to `127.0.0.1` by default so external traffic cannot bypass Caddy).
3. Set your domain in `.env`:

   ```dotenv
   FOLIO_CLUBS_DOMAIN=clubs.yourdomain.com
   FOLIO_CLUBS_TRUST_PROXY=172.16.0.0/12
   ```

4. Start with the Caddy TLS profile:

   ```bash
   # Alongside personal Folio (docker-compose.yml):
   docker compose --profile clubs-tls up -d --build

   # Standalone VPS (docker-compose.clubs.yml):
   docker compose -f docker-compose.clubs.yml --profile tls up -d --build
   ```

`Caddyfile.clubs` automatically obtains and renews TLS certificates, sets `Strict-Transport-Security` on non-localhost domains, forwards `Host` / `X-Forwarded-For` / `X-Forwarded-Proto`, and sets `flush_interval -1` so live SSE events on `/api/clubs/:id/events` stream immediately with zero proxy buffering.

### Option 2: Tailscale Serve (Private Tailnet) or Tailscale Funnel (Public HTTPS)

Ideal for a home server behind CGNAT with no router port forwarding. First start `folio-clubs` (port `3001` in `docker-compose.yml`, or `3000` in `docker-compose.clubs.yml`):

```bash
# Private club — reachable only by devices on your Tailscale tailnet:
tailscale serve --bg http://127.0.0.1:3001

# Public HTTPS — reachable by friends outside your tailnet (requires Funnel enabled in Tailscale ACLs):
tailscale funnel --bg http://127.0.0.1:3001
```

Check your live `https://<machine>.<tailnet>.ts.net` URL anytime:

```bash
tailscale serve status
# or:
tailscale funnel status
```

Because `folio-clubs` runs inside Docker, connections from `tailscale` on the host arrive via Docker's private bridge gateway, which `FOLIO_CLUBS_TRUST_PROXY=172.16.0.0/12` already trusts. (If running `node server/index.mjs` directly on the host without Docker, set `FOLIO_TRUST_PROXY=loopback`.)

### Option 3: Cloudflare Tunnel (`cloudflared`)

Exposes your hub over HTTPS with zero inbound firewall ports open on your home network or VPS.

**Quick test tunnel (ephemeral `*.trycloudflare.com` URL):**

```bash
# Use 3001 for docker-compose.yml (--profile clubs), or 3000 for docker-compose.clubs.yml:
cloudflared tunnel --url http://127.0.0.1:3001
```

**Persistent named tunnel on your own domain (`clubs.yourdomain.com`):**

```bash
cloudflared tunnel login
cloudflared tunnel create folio-clubs
cloudflared tunnel route dns folio-clubs clubs.yourdomain.com
```

Create `~/.cloudflared/config.yml` (replace `<TUNNEL_ID>`, and use `3000` for standalone `docker-compose.clubs.yml` or `3001` for `docker-compose.yml --profile clubs`):

```yaml
tunnel: <TUNNEL_ID>
credentials-file: /root/.cloudflared/<TUNNEL_ID>.json

ingress:
  - hostname: clubs.yourdomain.com
    service: http://127.0.0.1:3000
  - service: http_status:404
```

Run the tunnel:

```bash
cloudflared tunnel run folio-clubs
```

> **Cloudflare & SSE notes:** Folio sends a `: ping` SSE heartbeat every 25 seconds, which keeps `/api/clubs/:id/events` well under Cloudflare's 100-second idle timeout. Keep `FOLIO_CLUBS_TRUST_PROXY=172.16.0.0/12` (covers `cloudflared` on the host or inside Docker). If you also want Cloudflare's `CF-Connecting-IP` reflected, `cloudflared` automatically populates `X-Forwarded-For` for the origin.

---

## 4. Sign in with Apple & Sign in with Google Setup

Local profiles (`POST /api/clubs/auth/local`) are enabled by default (`FOLIO_CLUBS_LOCAL_AUTH=true`) so clubs work immediately with zero external accounts. Once you configure Sign in with Apple and/or Sign in with Google, you can set `FOLIO_CLUBS_LOCAL_AUTH=false` in `.env` to disable anonymous local profile sign-ups on public hubs. Folio verifies signed JWT ID tokens server-side against Apple's (`https://appleid.apple.com/auth/keys`) and Google's (`https://www.googleapis.com/oauth2/v3/certs`) JWKS using Node's built-in `node:crypto` (no client secrets need to be stored on your server).

### Sign in with Apple (`FOLIO_APPLE_CLIENT_ID`)

1. Sign in to the [Apple Developer Portal](https://developer.apple.com/account/resources/identifiers/list) (**Certificates, Identifiers & Profiles → Identifiers**).
2. **iOS / macOS native app:** Select your App ID (for example `com.example.folio`) and enable the **Sign in with Apple** capability.
3. **Web (optional):** Register a **Services ID** (for example `com.example.folio.web`), enable **Sign in with Apple**, select your primary App ID, and register your HTTPS domain (`clubs.yourdomain.com`) and return URL.
4. Add every Apple audience (App Bundle ID and, if used, Web Services ID) comma-separated in `.env`:

   ```dotenv
   FOLIO_APPLE_CLIENT_ID=com.example.folio,com.example.folio.web
   ```

5. Apply the change:

   ```bash
   docker compose --profile clubs up -d
   # or standalone:
   docker compose -f docker-compose.clubs.yml up -d
   ```

### Sign in with Google (`FOLIO_GOOGLE_CLIENT_ID`)

1. Open [Google Cloud Console → APIs & Services → Credentials](https://console.cloud.google.com/apis/credentials) and configure the **OAuth consent screen**.
2. Create **OAuth 2.0 Client IDs** for the client platforms your club uses:
   - **iOS:** Bundle ID matching your Folio iOS app → yields `<ios-id>.apps.googleusercontent.com`.
   - **Android:** Package name + SHA-1 signing certificate fingerprint → yields `<android-id>.apps.googleusercontent.com`.
   - **Web application:** Add your public hub origin (e.g. `https://clubs.yourdomain.com`) under **Authorized JavaScript origins** → yields `<web-id>.apps.googleusercontent.com`.
3. Add all Client IDs comma-separated in `.env`:

   ```dotenv
   FOLIO_GOOGLE_CLIENT_ID=<ios-id>.apps.googleusercontent.com,<android-id>.apps.googleusercontent.com,<web-id>.apps.googleusercontent.com
   ```

4. Restart the hub container (`docker compose ... up -d`).

> **Security note:** Folio strictly requires `email_verified: true` on Google ID tokens, enforces single-use ID token replay protection, and only accepts canonical `RS256` / `ES256` tokens matching your configured Client IDs, valid issuer, expiration, `iat`, and SHA-256-hashed nonce preimage.

### Verify Your Hub & Auth Providers

Check `/api/health`:

```bash
curl -s https://clubs.yourdomain.com/api/health
```

Expected response in `FOLIO_MODE=clubs`:

```json
{
  "ok": true,
  "mode": "clubs",
  "clubsEnabled": true,
  "authProviders": {
    "local": true,
    "apple": true,
    "google": true
  }
}
```

Check `/api/clubs/auth/providers`:

```bash
curl -s https://clubs.yourdomain.com/api/clubs/auth/providers
```

Expected response:

```json
{
  "local": true,
  "apple": true,
  "google": true
}
```

Confirm personal routes are disabled in `FOLIO_MODE=clubs` (should return HTTP `404`):

```bash
curl -s -o /dev/null -w "%{http_code}\n" https://clubs.yourdomain.com/api/books
```

---

## 5. Connecting Clients (iOS, macOS, Android, and Web)

All Folio clients share the same `/api/clubs/*` contract and signed `fc1` session tokens (30-day lifetime).

### Folio iOS, macOS, and Android (Bearer Token Flow)

1. Point the app's **Book Clubs Hub URL** to your hub (for example `https://clubs.yourdomain.com`).
2. Discover enabled sign-in methods with `GET /api/clubs/auth/providers`.
3. Authenticate with one of:
   - **Apple:** Generate a random `rawNonce`, pass its lowercase hex `SHA-256(rawNonce)` to Apple (`ASAuthorizationAppleIDRequest` on native or Web Crypto `crypto.subtle.digest('SHA-256', ...)` on web), then `POST /api/clubs/auth/apple` with `{ "id_token": "<apple-jwt>", "nonce": "<raw-nonce>", "display_name": "<optional-initial-name>" }`. Whenever an ID token contains a `nonce` claim, Folio strictly verifies `sha256(body.nonce) === payload.nonce`.
   - **Google:** Complete Google Sign-In (if supplying a `nonce` to Google, pass `SHA-256(rawNonce)` to Google and send `rawNonce` to Folio), then `POST /api/clubs/auth/google` with `{ "id_token": "<google-jwt>", "nonce": "<raw-nonce-if-used>" }`.
   - **Local / Invite-only:** `POST /api/clubs/auth/local` with `{ "display_name": "Alex", "avatar_color": "#e2729b" }` (when `FOLIO_CLUBS_LOCAL_AUTH=true`).
4. Save the returned `token` in secure platform storage (Keychain on iOS/macOS, Keystore/EncryptedSharedPreferences on Android) and attach `Authorization: Bearer <token>` to all `/api/clubs/*` requests—including live SSE streams (`GET /api/clubs/:id/events`). Calling `POST /api/clubs/auth/logout` revokes only that session on the server and closes its active SSE streams without signing out your other devices.
5. Native Bearer clients do not send browser `Origin` or `Sec-Fetch-Site` headers and work seamlessly with Folio's CSRF protections.

### Folio Web (Same-Origin Cookie or Cross-Origin Hub)

- **Same-origin (recommended):** Open `https://clubs.yourdomain.com` directly (or use the Book Clubs view inside your all-in-one Folio). Every auth endpoint sets the `folio_club_session` cookie (`HttpOnly; SameSite=Lax; Secure` over HTTPS), which the browser attaches automatically to `fetch()` calls and `EventSource('/api/clubs/:id/events')`.
- **Cross-origin (e.g., personal Folio at `https://books.yourdomain.com` talking to a dedicated hub at `https://clubs.yourdomain.com`):**
  1. Add your web app's origin to `FOLIO_ALLOWED_ORIGINS` in `.env` on the Book Clubs Hub:

     ```dotenv
     FOLIO_ALLOWED_ORIGINS=https://books.yourdomain.com
     ```

  2. Restart `folio-clubs`. Folio emits CORS headers (`Access-Control-Allow-Origin`, `Access-Control-Allow-Credentials: true`, `Vary: Origin`) **only** for origins explicitly listed in `FOLIO_ALLOWED_ORIGINS`—never `*` wildcards.
  3. Cross-origin web clients can authenticate with `Authorization: Bearer <token>` (or credentialed requests when configured) and join clubs via `POST /api/clubs/join` with `{ "invite_code": "XXXX-XXXX" }`.

---

## 6. Backup & Security Checklist

### Backing Up `folio-clubs-data` (SQLite WAL-Safe)

Folio runs SQLite in **WAL (`Write-Ahead Logging`) mode**, so recent writes live in `folio.db-wal` alongside `folio.db`. Never copy `folio.db` alone from a live container—use one of the two WAL-safe methods below.

#### Method 1: Online zero-downtime snapshot (`VACUUM INTO`)

Runs as the container's `PUID:PGID` user via `su-exec` so file ownership in `/data` is never disturbed, and produces a single self-contained `.db` file:

```bash
docker compose -f docker-compose.clubs.yml exec -T folio-clubs \
  sh -c 'rm -f /tmp/folio-clubs-backup.db && su-exec "${PUID:-1000}:${PGID:-1000}" node -e "import(\"node:sqlite\").then(({DatabaseSync}) => { const db = new DatabaseSync(\"/data/folio.db\"); db.exec(\"PRAGMA busy_timeout = 5000\"); db.prepare(\"VACUUM INTO ?\").run(\"/tmp/folio-clubs-backup.db\"); db.close(); })"'
docker cp folio-clubs:/tmp/folio-clubs-backup.db "./folio-clubs-$(date +%F).db"
chmod 600 "./folio-clubs-$(date +%F).db"
docker compose -f docker-compose.clubs.yml exec -T folio-clubs rm -f /tmp/folio-clubs-backup.db
```

*(If running via `docker-compose.yml --profile clubs` or `--profile clubs-tls`, replace `-f docker-compose.clubs.yml` with `--profile clubs` or `--profile clubs-tls` in all `docker compose` commands.)*

#### Method 2: Cold volume archive (stop → archive → start)

Stopping `folio-clubs` checkpoints and closes the WAL cleanly before archiving the whole Docker volume:

```bash
VOLUME_NAME=$(docker inspect folio-clubs --format '{{range .Mounts}}{{if eq .Destination "/data"}}{{.Name}}{{end}}{{end}}')
docker compose -f docker-compose.clubs.yml stop folio-clubs
docker run --rm -v "${VOLUME_NAME}:/data:ro" -v "$PWD:/backup" alpine \
  tar czf "/backup/folio-clubs-data-$(date +%F).tar.gz" -C /data .
chmod 600 "./folio-clubs-data-$(date +%F).tar.gz"
docker compose -f docker-compose.clubs.yml start folio-clubs
```

> **Backup file permissions:** Always keep exported `.db` and `.tar.gz` backups restricted (`chmod 600`) and encrypted off-host—when `FOLIO_CLUB_SECRET` is blank, the auto-generated session signing key (`internal.club_session`) lives inside `folio.db`.

To restore a backup `.db` file, stop `folio-clubs`, remove old `folio.db-wal` and `folio.db-shm` files inside `/data`, copy the backup to `/data/folio.db`, and start `folio-clubs` (the entrypoint automatically fixes ownership to `PUID:PGID`).

### Managing & Rotating `FOLIO_CLUB_SECRET`

- **Default (blank):** On first boot, Folio generates a 256-bit cryptographically random secret and stores it in SQLite (`settings` key `internal.club_session`, never exposed over any API).
- **Explicit secret:** Generate one with `openssl rand -hex 32` (minimum **32 characters** enforced at startup) and place it in `.env` as `FOLIO_CLUB_SECRET=...`.
- **Per-session revocation vs. global rotation:** Signing out via `POST /api/clubs/auth/logout` revokes only that session in `club_sessions` and disconnects its SSE streams. Replacing `FOLIO_CLUB_SECRET` and restarting `folio-clubs` immediately invalidates every active `fc1` session token and cookie across all users (Apple and Google users tap Sign In again to resume their existing profile; **note** that local-only profiles rely on their stored session token, so notify local-only members before rotating).
- Never commit `.env` to Git; Folio never prints `FOLIO_CLUB_SECRET` in startup or error logs.

### Configuring `FOLIO_TRUST_PROXY` Behind Reverse Proxies

Folio enforces per-IP rate limits on `POST /api/clubs/auth/*` (20 attempts / 10 min), `POST /api/clubs/join` (15 attempts / 10 min), and club writes (120 / min), plus per-IP SSE caps (20 concurrent streams), and sets the `Secure` cookie flag based on HTTPS detection. Configure `FOLIO_CLUBS_TRUST_PROXY` (mapped to `FOLIO_TRUST_PROXY` inside `folio-clubs`) accurately:

| Deployment Topology | Recommended `FOLIO_CLUBS_TRUST_PROXY` |
| --- | --- |
| Caddy sidecar (`--profile clubs-tls` / `--profile tls`), Docker reverse proxy (Traefik, NPM), or host tunnel (`tailscale`, `cloudflared`) forwarding into Docker | `172.16.0.0/12` *(default)* |
| Reverse proxy on the same host with Folio running natively via `npm start` (no Docker) | `loopback` |
| Separate reverse proxy machine on your LAN | That proxy's exact IP, e.g. `192.168.1.5` |
| Direct exposure (`FOLIO_CLUBS_BIND=0.0.0.0`) with **no** reverse proxy in front | `false` *(prevents clients from spoofing `X-Forwarded-For`)* |

### Production Security Checklist

- [ ] **HTTPS enabled** (Caddy, Tailscale, or Cloudflare Tunnel) before inviting members outside your home LAN.
- [ ] **Direct app port kept on loopback** (`FOLIO_CLUBS_BIND=127.0.0.1`, default) so clients cannot bypass Caddy TLS or spoof proxy headers.
- [ ] **`FOLIO_CLUBS_TRUST_PROXY` matches your proxy** (`172.16.0.0/12` behind Docker proxy; `false` if binding `0.0.0.0` with no proxy).
- [ ] **Disable anonymous local sign-ups on public OIDC hubs** (`FOLIO_CLUBS_LOCAL_AUTH=false` once Apple/Google Client IDs are configured).
- [ ] **`FOLIO_ALLOWED_ORIGINS` kept empty** unless a separate web origin explicitly needs cross-origin browser access.
- [ ] **Invite codes rotated** (`PATCH /api/clubs/:id` with `{ "rotate_invite_code": true }`) if an invite code is posted publicly by mistake.
- [ ] **Scheduled WAL-safe backups** (`chmod 600`) tested with a restore at least once.
- [ ] **Regular image updates** (`git pull && docker compose -f docker-compose.clubs.yml up -d --build`, or `pull && up -d` for GHCR images).
