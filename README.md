# folio — Self-Hosted Editorial Library & Kindle Hub

A personal book library, virtual home bookshelf mirror, multi-directory EPUB discovery portal, and Send-to-Kindle app built for home servers, tablets, and phones (installable PWA).

## Quick Start (Docker)

```bash
cp .env.example .env
# Core stack: Folio (port 3000) + Calibre-Web-Automated (port 8083)
docker compose up -d --build
```

Open `http://<server-address>:3000`. Everything Folio stores lives in `./data` (the `folio.db` library, `epubs/`, cached `covers/`, the `watch/` folder and `cwa-ingest/`), so backing up that one folder backs up the library.

### Optional Companion Profiles

You **do not** need Docker profiles to add extra public or custom OPDS book directories—add those anytime right inside **Folio → Directories**.

Use Docker profiles only when you also want to spin up optional download containers alongside Folio:

```bash
# Add Shelfmark (http://shelfmark:8084)
docker compose --profile shelfmark up -d

# Add Readarr + Prowlarr (http://readarr:8787, http://prowlarr:9696)
docker compose --profile arr up -d
```

Shelfmark and Readarr results are catalog records: choosing one adds the book to your shelf, and the download itself stays with that app.

## Configuration (`.env`)

Every value is optional.

| Variable | What it does |
| --- | --- |
| `FOLIO_PORT` | Port Folio is published on (default `3000`). |
| `FOLIO_PASSWORD` | Turns sign-in on. Empty (the default) leaves Folio open to anyone who can reach it. |
| `FOLIO_USER` | Sign-in name (default `folio`). |
| `FOLIO_ALLOWED_ORIGINS` | Only for a reverse proxy that does not pass the `Host` header through: comma-separated public addresses, e.g. `https://books.example.com`. |
| `FOLIO_SEED_DEMO` | `false` starts with one empty shelf instead of the sample library. Read on the first start only. |
| `KINDLE_EMAIL`, `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM` | Send-to-Kindle by email. They fill in settings that are still blank; what you save under **Directories** wins. |
| `SHELFMARK_URL`, `SHELFMARK_API_KEY`, `READARR_URL`, `READARR_API_KEY` | Registered as search directories on the first start. Later changes are made under **Directories**. |

Running without Docker, the server also reads `PORT`, `HOST`, `DATA_DIR`, `WATCH_DIR`, `CWA_INGEST_DIR` and `LOG_LEVEL` (default `warn`).

### Sign-in

Set `FOLIO_PASSWORD` before exposing Folio beyond your home network (Tailscale, a reverse proxy, a port forward). The browser shows its own name-and-password prompt, and a device stays signed in for 30 days. Use a real password rather than a short PIN: twenty wrong guesses from one address lock that address out for ten minutes, and nothing more than that slows a guesser down. Over plain `http://` the password crosses the network unencrypted, so put HTTPS in front of Folio (a reverse proxy or Tailscale Serve) when it leaves the house.

Folio refuses changes that another website tries to make through your browser. Behind a reverse proxy this works as long as the proxy forwards the original `Host` header (or sets `X-Forwarded-Host`); if it cannot, list the public address in `FOLIO_ALLOWED_ORIGINS`.

### Sending to a Kindle

* **By email:** fill in the Kindle address and SMTP details under **Directories**. The sender address has to be on your Amazon *Approved Personal Document E-mail List*, and Amazon accepts files up to 50 MB.
* **Without email:** Folio copies the file into Calibre-Web-Automated's ingest folder and CWA takes it from there.

Every book Folio fetches is also copied into that ingest folder, so it shows up in Calibre-Web-Automated as well.

### Search directories

Standard Ebooks, Project Gutenberg, OpenLibrary and the server's `watch/` folder are built in. Custom OPDS catalogs and extra folders are added under **Directories**. A catalog on your own network (for example `http://calibre-web-automated:8083/opds`) can be reached once you have added it there; other private addresses are refused.

Cover art in search results is fetched by the Folio server rather than by your phone or browser. Standard Ebooks refuses images that another site's page asks for, and a password-protected catalog only knows the server. Folio fetches only the covers its own searches returned.

## Local Development

Needs Node 22.13 or newer (the server uses the built-in `node:sqlite`).

```bash
npm install
npm run build
npm start
# Open http://localhost:3000
```

Other commands:

```bash
npm run dev        # API on :3000 plus Vite with hot reload on http://127.0.0.1:5173
npm run typecheck  # TypeScript, strict
npm test           # server tests (node --test); they use temporary folders, never ./data
```

On Windows PowerShell, script policy may block `npm`; use `npm.cmd` instead (`npm.cmd run build`).

The server only picks up changes under `server/` when it is restarted. `npm run build` rewrites `dist/`, which a running server serves straight away, so restart it after a build that changed both.
