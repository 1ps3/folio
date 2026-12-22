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
* `server/index.mjs` — Entry point only: builds the app, listens (default port `3000`), reports whether sign-in is on, shuts down cleanly.
* `server/app.mjs` — `buildApp()`: every API route with its input validation, plus static serving of `dist/` and cached covers `/data/covers/`. The tests drive it through `app.inject()` without opening a port.
* `server/auth.mjs` — Optional sign-in (`FOLIO_PASSWORD`: the browser's Basic prompt, a signed 30-day session cookie, lockout after repeated failures), refusal of writes that another website starts in the visitor's browser, and a few response headers.
* `server/net.mjs` — The one place that makes outbound HTTP(S) requests. Refuses private and reserved addresses unless the caller allows that host, re-checks every redirect, caps size and time, and sends a directory's credentials to its own origin only.
* `server/acquire.mjs` — The fetch queue (two jobs at a time): download or copy the file, confirm from its first bytes that it is an EPUB or PDF, cache the cover, shelve the book, hand it to the Kindle pipeline. `shelfmark://` and `readarr://` results are shelved as catalog records only (job status `cataloged`). Also fetches search-result artwork for the page (`GET /api/search/cover`), limited to links that a search returned.
* `server/errors.mjs` — `UserError`: a message that is safe to show, with its HTTP status.
* `server/db.mjs` — Native `node:sqlite` (`DatabaseSync`) schema (`shelves`, `books`, `directories`, `queue_jobs`, `settings`), initial seed data (`FOLIO_SEED_DEMO=false` skips the sample library), shelf-slot ordering helpers, and startup maintenance (URL migrations, at least one shelf, stray books re-homed, interrupted jobs marked failed, ledger trimmed). Stores data in `data/folio.db`, EPUBs in `data/epubs/`, covers in `data/covers/`, watch folder in `data/watch/`, CWA ingest in `data/cwa-ingest/`.
* `server/directories.mjs` — Parallel multi-source search adapters:
  * Built-in public sources: **Standard Ebooks** (public HTML RDFa catalog search + direct EPUB3 download), **Project Gutenberg** (Gutendex API `https://gutendex.com/books/`), **OpenLibrary / IA** (`openlibrary.org/search.json` + public IA EPUB links), **Local Server Folder** (`data/watch`).
  * User-added runtime sources: **Custom OPDS / Atom XML feeds** (`fast-xml-parser`, supports `{searchTerms}` + Basic Auth), **Local folders**, **Shelfmark**, and **Readarr**.
  * OpenLibrary ISBN lookup (`GET /api/isbn/:isbn`).
* `server/kindle.mjs` — Kindle delivery via direct SMTP (`nodemailer` to `@kindle.com`) or handoff copy into Calibre-Web-Automated's ingest directory.
* `test/*.test.mjs` — `node --test` suites for the network guard, the API, the fetch queue, sign-in, and database start-up. `test/helpers.mjs` holds the fixtures (temporary data folder, mock catalog server, fake SMTP server, tiny real EPUB/PDF/JPEG files). Nothing in them touches `data/` or the internet.

### Frontend (Vite + React 19 + TypeScript + Tailwind CSS v4 + Phosphor Icons)
* `src/App.tsx` — App shell (Tablet/Desktop left rail + Mobile sticky header & 5-tab fixed bottom nav), global state, acquisition queue polling, toasts. The current view lives in the URL hash (`#/library`), so reload and the back button keep their place.
* `src/api.ts` & `src/types.ts` — Typed REST client and domain models.
* `src/format.ts` — File-kind and file-size labels (`EPUB` / `PDF`) and error text shared by the views.
* `src/components/Book3D.tsx` — Unified true-3D clothbound hardcover & spine-out bookcase volume.
* `src/components/LibrarySlip.tsx` — Tilted archival `Ex Libris` checkout slip with vector perforation.
* `src/components/AddBookModal.tsx` — Add physical book via ISBN lookup or upload `.epub`/`.pdf`.
* `src/views/JournalView.tsx` — *The folio journal* spread, interactive 3D spine turn, inline editable marginalia, horizontal waiting strip.
* `src/views/LibraryView.tsx` — Virtual home mirror with `3D Covers` ↔ wrapping `Spine Shelf` toggle, room creation, move-between-shelves, left/right shelf reordering, a two-tap `Remove` for the pulled book, and removal of an empty shelf.
* `src/views/DigView.tsx` — Live multi-directory search, dynamic source filter pills, live per-source telemetry, one-click EPUB fetch, and Kindle Acquisition Ledger.
* `src/views/SlipView.tsx` — *From the shelf to your Kindle* flow, tilted archival slip, and reading progress scrubber.
* `src/views/DirectoriesView.tsx` — Add/test/toggle/delete custom OPDS feeds, local folders, Shelfmark, Readarr + Kindle SMTP & CWA settings.

### Docker & PWA
* `Dockerfile` — Multi-stage `node:24-alpine` build + runtime, with a `HEALTHCHECK` on `/api/health`.
* `docker-compose.yml` — Default stack (`folio` + `calibre-web-automated`), plus optional `--profile shelfmark` and `--profile arr` (`readarr` + `prowlarr`).
* `public/manifest.webmanifest`, `public/icon.svg`, `public/icon-192.png`, `public/icon-512.png`, `public/icon-maskable-512.png`, `public/apple-touch-icon.png` — Installable iOS/Android PWA metadata. The PNGs are renders of `icon.svg` (iOS ignores an SVG touch icon, Android wants PNG sizes).
* `.env.example` & `README.md` — Environment template (sign-in, reverse proxy, Kindle mail, companion URLs) and quick-start instructions.

---

## Local Commands (Windows PowerShell Note)
On this Windows host, PowerShell script policy blocks `npm.ps1`, so use **`npm.cmd`**:
```powershell
npm.cmd run typecheck
npm.cmd run build
npm.cmd test            # server tests; they use temporary folders, never data/
node server/index.mjs   # serves built app + API at http://localhost:3000
```
A running server keeps its old `server/` code until it is restarted, while `npm.cmd run build` replaces the `dist/` it serves at once. Restart it after a build so the page and the API match.

---

## Cleanup & Hardening List — Status
Where each item from the previous handoff stands after the audit pass.

1. **Real camera barcode scanning in `AddBookModal.tsx` — not built.** A browser only gives a page the camera (and `BarcodeDetector`) on HTTPS or `localhost`, so it cannot work over plain `http://` on a LAN address and could not be tested here. ISBNs are still typed and looked up on OpenLibrary, and the copy that promised camera scanning now describes ISBN entry. Serve Folio over HTTPS first (reverse proxy or Tailscale), then add `BarcodeDetector` with a fallback library for iOS Safari.
2. **Drag-and-drop shelf ordering (`@dnd-kit`) — not built.** It needs a new dependency and touch testing on real devices. The server side is ready: `POST /api/books/:id/reorder` takes `{ "delta": -1 | 1 }` or an absolute `{ "position": n }` and keeps every shelf's slots gap-free, so a drop handler only has to send the new position. `← Left` / `Right →` already use it.
3. **Shelfmark & Readarr download actions — not implemented, on purpose.** Folio searches both, and acquiring one of their results shelves the metadata as a catalog record (job status `cataloged`, button `+ Add to Shelf →`); the download itself stays with those apps. The assistant doing this pass chose not to automate downloads through them. It is not a technical blocker.
4. **EPUB preview & delete/edit book UI — delete is done, the rest is not.** `LibraryView.tsx` has a two-tap `Remove` for the pulled book (its stored file and cached cover go with it) and `Remove this empty shelf`. The in-browser preview (`foliate-js`) and an edit sheet are not built. `PATCH /api/books/:id` already validates every editable field (title, author, year, ISBN, pages, spine colours, edition label, cover), so the edit sheet is front-end work only.
5. **Security & robustness polish — done, except cover cropping.**
   * Sign-in: set `FOLIO_PASSWORD` (and optionally `FOLIO_USER`). The browser asks once, then a signed, HttpOnly session cookie lasts 30 days. Twenty failures from one address lock that address out for ten minutes. `/api/health`, the manifest and the icons stay public.
   * A write that another website starts in the visitor's browser is refused (`Sec-Fetch-Site`, then `Origin` against the host). `FOLIO_ALLOWED_ORIGINS` lists extra origins for reverse proxies.
   * Outbound requests all go through `server/net.mjs`: private and reserved addresses are refused after DNS resolution and again on every redirect, with size and time caps. A home-network address is reachable only as the host of a directory the user added, and a directory's credentials go to its own origin only.
   * Uploads and downloads are judged by their first bytes (EPUB or PDF) and capped at 100 MB and 200 MB. Stored passwords and API keys leave the API masked.
   * A shelved book's cover is fetched once and served from `data/covers/`. Search-result artwork comes through `GET /api/search/cover`: the server fetches it, because Standard Ebooks refuses an image that another site's page asks for and a private OPDS catalog needs its password. That route fetches only links one of its own searches returned and passes on only real images (4 MB cap). Cropping banners out of remote covers is not built.
   * `npm.cmd test` runs 115 `node --test` cases.
6. **PWA service worker & offline shell — not built.** A service worker also needs HTTPS or `localhost`. Done in its place: PNG home-screen icons, a maskable icon, and `id` / `scope` in the manifest.

### Open Decisions & Known Gaps
* **A fetch or upload never fills in a book that is already shelved.** It always adds a new book, so fetching a title that was catalogued without a file (every sample book, anything added by ISBN) leaves two records. This was the behaviour before the pass too. Attaching the file to the matching record instead is a product choice; it would go where `runJob` in `server/acquire.mjs` and the upload route in `server/app.mjs` call `insertBook`.
* **The sample library has Kindle states but no files.** `Send to Kindle` on those eight books now says there is no file, where it used to mark them sent without sending anything. `FOLIO_SEED_DEMO=false` starts with one empty shelf, on a fresh `data/` folder only.
* **No `Content-Security-Policy` or frame-blocking header.** Left off so a home dashboard can embed Folio in a frame. They would go beside the other response headers in `server/auth.mjs`.
* **Behind a reverse proxy the lockout counts the proxy's address**, because Fastify's `trustProxy` is off: twenty bad guesses block new sign-ins through that proxy for ten minutes (people already signed in are not affected). Turn `trustProxy` on only for a proxy you run yourself.
* **Not exercised in this pass:** building the Docker image (no Docker on the dev machine), installing to an iOS home screen, and delivery through a real mail server (the tests use a local fake SMTP server).
