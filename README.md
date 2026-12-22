# folio — Self-Hosted Editorial Library & Kindle Hub

A personal book library, virtual home bookshelf mirror, multi-directory EPUB discovery portal, and Send-to-Kindle app built for home servers, tablets, and phones (installable PWA).

## Quick Start (Docker)

```bash
cp .env.example .env
# Core stack: Folio (port 3000) + Calibre-Web-Automated (port 8083)
docker compose up -d --build
```

### Optional Companion Profiles

You **do not** need Docker profiles to add extra public or custom OPDS book directories—add those anytime right inside **Folio → Directories**.

Use Docker profiles only when you also want to spin up optional download containers alongside Folio:

```bash
# Add Shelfmark (http://shelfmark:8084)
docker compose --profile shelfmark up -d

# Add Readarr + Prowlarr (http://readarr:8787, http://prowlarr:9696)
docker compose --profile arr up -d
```

## Local Development

```bash
npm install
npm run build
npm start
# Open http://localhost:3000
```
