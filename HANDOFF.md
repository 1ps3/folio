# Folio — Engineering & Design Handoff

## Project Goal
**Folio** is a self-hosted personal book library, virtual home bookshelf mirror, multi-directory EPUB discovery portal (Seerr/Sonarr-style), and Send-to-Kindle PWA designed to run on a local home server via Docker and feel native on both **iPhone** and **Tablet/Desktop**.

Workspace root: `C:\Users\JR\Documents\Google Projects\pdfs` (leave the existing `design/` folder untouched).

---

## Locked-In Aesthetic & Design Rules (Do Not Regress)
Inspired primarily by **Beyond the Groove** (`beyondthegroove.app`), **Object & Archive**, **Creative Reference Library (CRL®)**, and **Codapress Publishing**:

* **Surface & Neutral Tokens (`src/index.css`):**
  * Warm espresso charcoal (zero blue/slate cast): `--bg-main: #171614`, `--bg-rail: #12110f`, `--bg-elev: #1e1d1b`, `--bg-elev-2: #262421`
  * Warm ink: `--ink: #f4f1ea`, `--ink-2: #c9c4ba`, `--muted: #8f887d`, `--faint: #6f6a62`
  * Subtle newspaper hairline dividers: `--rule: rgba(244, 241, 234, 0.09)` (avoid boxing widgets with heavy 1px cards)
  * Archival paper slip: `--paper: #f3efe8`, `--paper-ink: #171614`
* **Locked Accent (Rosewood Pink Binding):** `--accent: #e2729b`, `--accent-deep: #a8385f`
* **Locked Typography (Self-Hosted via `@fontsource/*` in `src/main.tsx`):**
  * Display & UI Sans: **Geist** (tight `-0.045em` headlines)
  * Book Titles, Masthead `journal`, & Marginalia: **Source Serif 4** (`italic 400`)
  * Catalog & Telemetry Labels: **Geist Mono** (`0.10–0.14em` uppercase tracking)
* **3D Book & Virtual Shelf Rules (`src/components/Book3D.tsx`, `src/index.css`):**
  * **No text baked onto cover artwork** (covers in `public/covers/` are cropped pure fine-art jackets; title/author live in page typography).
  * **No flat paper slab** sticking out the right side of the book.
  * **No status dots/radios on spines.**
  * **One unified `<Book3D />` spine component** is shared across `Journal`, `3D Covers`, `Spine Shelf`, `Dig Next`, and `Shelf Slip`.
  * On `Spine Shelf` (`src/views/LibraryView.tsx`), `.book3d-shelf-slot .book3d.pose-spine` has `pointer-events: none` so neighboring 3D faces never steal hovers/clicks, `.pulled` expands slot width (`calc(var(--bd) + 56px)`) so neighbors slide aside cleanly, and `ResizeObserver` packs books into wrapped multi-tier walnut shelves automatically.
  * On phone viewports (`max-width: 767px`), scrollbars are hidden cleanly while keeping touch scrolling.
* **Archival Library Slip (`src/components/LibrarySlip.tsx`):**
  * Keep the `On Kindle ✓` pill strictly single-line (`whitespace-nowrap shrink-0`) and preserve the crisp vector SVG serrated bottom tear edge.

---

## Codebase Map

### Backend (Node 24/26 + Fastify + Built-in `node:sqlite`)
* `server/index.mjs` — Fastify API server + static serving of `dist/` and cached covers `/data/covers/`. Default port `3000`.
* `server/db.mjs` — Native `node:sqlite` (`DatabaseSync`) schema (`shelves`, `books`, `directories`, `queue_jobs`, `settings`), initial seed data, and automatic URL migrations. Stores data in `data/folio.db`, EPUBs in `data/epubs/`, covers in `data/covers/`, watch folder in `data/watch/`, CWA ingest in `data/cwa-ingest/`.
* `server/directories.mjs` — Parallel multi-source search adapters:
  * Built-in public sources: **Standard Ebooks** (public HTML RDFa catalog search + direct EPUB3 download), **Project Gutenberg** (Gutendex API `https://gutendex.com/books/`), **OpenLibrary / IA** (`openlibrary.org/search.json` + public IA EPUB links), **Local Server Folder** (`data/watch`).
  * User-added runtime sources: **Custom OPDS / Atom XML feeds** (`fast-xml-parser`, supports `{searchTerms}` + Basic Auth), **Local folders**, **Shelfmark**, and **Readarr**.
  * OpenLibrary ISBN lookup (`GET /api/isbn/:isbn`).
* `server/kindle.mjs` — Kindle delivery via direct SMTP (`nodemailer` to `@kindle.com`) or handoff copy into Calibre-Web-Automated's ingest directory.

### Frontend (Vite + React 19 + TypeScript + Tailwind CSS v4 + Phosphor Icons)
* `src/App.tsx` — App shell (Tablet/Desktop left rail + Mobile sticky header & 5-tab fixed bottom nav), global state, acquisition queue polling, toasts.
* `src/api.ts` & `src/types.ts` — Typed REST client and domain models.
* `src/components/Book3D.tsx` — Unified true-3D clothbound hardcover & spine-out bookcase volume.
* `src/components/LibrarySlip.tsx` — Tilted archival `Ex Libris` checkout slip with vector perforation.
* `src/components/AddBookModal.tsx` — Add physical book via ISBN lookup or upload `.epub`/`.pdf`.
* `src/views/JournalView.tsx` — *The folio journal* spread, interactive 3D spine turn, inline editable marginalia, horizontal waiting strip.
* `src/views/LibraryView.tsx` — Virtual home mirror with `3D Covers` ↔ wrapping `Spine Shelf` toggle, room creation, move-between-shelves, and left/right shelf reordering.
* `src/views/DigView.tsx` — Live multi-directory search, dynamic source filter pills, live per-source telemetry, one-click EPUB fetch, and Kindle Acquisition Ledger.
* `src/views/SlipView.tsx` — *From the shelf to your Kindle* flow, tilted archival slip, and reading progress scrubber.
* `src/views/DirectoriesView.tsx` — Add/test/toggle/delete custom OPDS feeds, local folders, Shelfmark, Readarr + Kindle SMTP & CWA settings.

### Docker & PWA
* `Dockerfile` — Multi-stage `node:24-alpine` build + runtime.
* `docker-compose.yml` — Default stack (`folio` + `calibre-web-automated`), plus optional `--profile shelfmark` and `--profile arr` (`readarr` + `prowlarr`).
* `public/manifest.webmanifest` & `public/icon.svg` — Installable iOS/Android PWA metadata.
* `.env.example` & `README.md` — Environment template and quick-start instructions.

---

## Local Commands (Windows PowerShell Note)
On this Windows host, PowerShell script policy blocks `npm.ps1`, so use **`npm.cmd`**:
```powershell
npm.cmd run typecheck
npm.cmd run build
node server/index.mjs   # serves built app + API at http://localhost:3000
```

---

## Suggested Cleanup & Hardening Opportunities for Next Pass
1. **Real camera barcode scanning in `AddBookModal.tsx`:** Currently supports manual ISBN lookup via OpenLibrary; wiring live camera capture (`BarcodeDetector` API with `html5-qrcode` fallback) completes the phone bookshelf-scanning loop.
2. **Drag-and-drop shelf ordering (`@dnd-kit`):** `LibraryView.tsx` currently reorders via `← Left` / `Right →` buttons; adding touch-friendly drag-and-drop onto wrapped shelf tiers would elevate the physical mirror.
3. **Shelfmark & Readarr download actions in `POST /api/acquire`:** `server/directories.mjs` handles searching Shelfmark & Readarr and builds `shelfmark://` / `readarr://` URLs; `server/index.mjs` should trigger their respective download endpoints when acquiring those protocols.
4. **In-browser EPUB preview (`foliate-js`) & delete/edit book UI:** Add a clean delete/edit book sheet (cover upload, custom spine color picker, edition label) and optional EPUB preview before emailing to Kindle.
5. **Security & robustness polish:** Add optional basic auth/PIN lock for LAN/Tailscale exposure, SSRF/URL validation on custom OPDS URLs, cover crop/proxy handling for remote covers that include ugly banners, and unit/API tests (`node --test`).
6. **PWA service worker & offline shell:** Add offline caching for the UI shell and library catalog metadata when browsing away from home LAN.
