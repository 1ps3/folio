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
  * On `Spine Shelf` (`src/views/LibraryView.tsx`), `.book3d-shelf-slot .book3d.pose-spine` has `pointer-events: none` so neighboring 3D faces never steal hovers/clicks, `.pulled` expands slot width (`calc(var(--bd) + 56px)`) so neighbors slide aside cleanly, deterministic per-book tilt gives spines an organic collision-free lean (with a casual lean on the last book of a row, straightening smoothly on hover/pull/select/drag), and `ResizeObserver` packs books into wrapped multi-tier walnut shelves inside a bounded scroll container.
  * Desktop sidebar stays pinned (`sticky top-0 self-start h-dvh`) with `overflow-x: clip` on `html, body` (never `overflow-x: hidden`, which breaks `position: sticky`). Long result/book lists in `DigView`, `TbrView`, and `LibraryView` scroll inside their own bounded containers.
  * On phone viewports (`max-width: 767px`), scrollbars are hidden cleanly while keeping touch scrolling.
* **Archival Library Slip (`src/components/LibrarySlip.tsx`):**
  * Keep the `On Kindle ✓` pill strictly single-line (`whitespace-nowrap shrink-0`) and preserve the crisp vector SVG serrated bottom tear edge.

---

## Codebase Map

### Backend (Node 22.13 or newer + Fastify + Built-in `node:sqlite`)
* `server/index.mjs` — Entry point only: builds the app, listens (`PORT`, else `FOLIO_PORT`, else `3000`), reports whether sign-in is on, shuts down cleanly. A setting that cannot be used (the port, `FOLIO_TRUST_PROXY`) stops the start with one sentence instead of a trace.
* `server/app.mjs` — `buildApp()`: every API route with its input validation, plus static serving of `dist/` and cached covers `/data/covers/`. Beside the book, shelf, directory, queue and settings routes, a book has its own file (`POST /api/books/:id/file` to attach or replace it, `GET /api/books/:id/download`, with `?inline=1` to show a PDF in the browser), its own cover picture (`POST /api/books/:id/cover`) and a preview (`GET /api/books/:id/preview` for the chapter list, `GET /api/books/:id/preview/:index` for one chapter). The tests drive it through `app.inject()` without opening a port. A book also has a reading place (`PUT /api/books/:id/place`, returned with the preview), a series and tags; `/api/tbr` holds the to-be-read list, and `POST /api/settings/test-kindle` mails a small text file to the Kindle.
* `server/auth.mjs` — Optional sign-in (`FOLIO_PASSWORD`: the browser's Basic prompt, a signed 30-day session cookie, lockout after repeated failures), refusal of writes that another website starts in the visitor's browser, and a few response headers. `parseTrustProxy()` turns `FOLIO_TRUST_PROXY` into Fastify's `trustProxy`. It accepts addresses, ranges and the names `loopback`, `linklocal` and `uniquelocal` only: Fastify 5 ignores a bare count of proxies, and `true` would believe a header that the visitor writes.
* `server/net.mjs` — The one place that makes outbound HTTP(S) requests. Refuses private and reserved addresses unless the caller allows that host, re-checks every redirect, caps size and time, and sends a directory's credentials to its own origin only.
* `server/acquire.mjs` — The fetch queue (two jobs at a time): download or copy the file, confirm from its first bytes that it is an EPUB or PDF, cache the cover, shelve the book, hand it to the Kindle pipeline. A file that belongs to a shelved book without one is attached to that book instead (the job's `book_id` then points at it). An EPUB from a local folder is shelved under the title and author it carries, not under its file name. `shelfmark://` and `readarr://` results are shelved as catalog records only (job status `cataloged`). Also fetches search-result artwork for the page (`GET /api/search/cover`), limited to links that a search returned. A download reports its progress while it runs (15 to 75 % of the job; `downloadShare()` in `DownloadBar.tsx` turns that back into 0 to 100).
* `server/library.mjs` — A shelved book's own files. `findFilelessTwin()` finds the book that an arriving file belongs to: one without a file that has the same ISBN (10- and 13-digit forms compare equal), or the same title by the same author (articles, accents, subtitles after "; or," and "Austen, Jane" / "J. Austen" spellings are evened out; when either side names no author, the title decides only if it points at exactly one book). `enrichShelvedBook()` fills in a blank year or ISBN and lets real artwork replace a stand-in cover, `storeBookFile()` stores or replaces the file, `epubDetails()` reads what an EPUB says about itself, and `storeCoverImage()` / `dropUnusedCover()` keep cover pictures under fingerprinted names (`<book id>-<hash>.jpg`), so a changed cover has a new address.
* `server/epub.mjs` — Reads EPUB files with Node built-ins only (no dependency): a ZIP reader that checks sizes, offsets and CRCs, the package document (title, author, year, ISBN, language, chapter order and names), the cover picture, and one chapter as plain text blocks (`heading`, `paragraph`, `quote`, `break`). The page never receives the book's own markup, so nothing in a book can run. Limits: 8 MB per document, 12 MB for a cover, 400,000 characters or 3,000 blocks per chapter (the answer says `truncated`), 1,000 chapters. A damaged, oversized or copy-protected file is refused with a plain sentence (HTTP 422). Windows-1252 text is decoded with the module's own table, because Node 22.13's `TextDecoder` turns its curly quotes and dashes into control characters.
* `server/errors.mjs` — `UserError`: a message that is safe to show, with its HTTP status.
* `server/db.mjs` — Native `node:sqlite` (`DatabaseSync`) schema (`shelves`, `books`, `directories`, `queue_jobs`, `settings`), initial seed data (`FOLIO_SEED_DEMO=false` skips the sample library), shelf-slot ordering helpers, and startup maintenance (URL migrations, at least one shelf, stray books re-homed, interrupted jobs marked failed, ledger trimmed). Stores data in `data/folio.db`, EPUBs in `data/epubs/`, covers in `data/covers/`, watch folder in `data/watch/`, CWA ingest in `data/cwa-ingest/`.
* `server/directories.mjs` — Parallel multi-source search adapters:
  * Built-in public sources: **Standard Ebooks** (public HTML RDFa catalog search + direct EPUB3 download), **Project Gutenberg** (Gutendex API `https://gutendex.com/books/`), **OpenLibrary / IA** (`openlibrary.org/search.json` + public IA EPUB links), **Local Server Folder** (`data/watch`).
  * User-added runtime sources: **Custom OPDS / Atom XML feeds** (`fast-xml-parser`, supports `{searchTerms}` + Basic Auth), **Local folders**, **Shelfmark**, and **Readarr**.
  * OpenLibrary ISBN lookup (`GET /api/isbn/:isbn`).
* `server/kindle.mjs` — Kindle delivery via direct SMTP (`nodemailer` to `@kindle.com`) or handoff copy into Calibre-Web-Automated's ingest directory, and the test message.
* `server/tbr.mjs` — The to-be-read list: search results saved without downloading. An entry leaves the list once its file is shelved.
* `server/peek.mjs` — A look inside a search result before fetching it (`POST /api/search/peek`). It hands the EPUB reader a stand-in for a file handle that asks the source for byte ranges (the first megabyte, which is all of most books, then 256 KB pieces; at most 40 MB). Nothing is written to disk; the last 30 looks are kept in memory for half an hour. `readEpubOpening()` in `epub.mjs` finds where the story starts: the first chapter by name, else the first running text that is not front matter, without Project Gutenberg's and the Internet Archive's own notices. `GET /api/search/about` brings OpenLibrary's description of a work. Search results carry `summary` (the book), `note` (this copy) and `language`.
* `test/*.test.mjs` — `node --test` suites for the network guard, the API, the fetch queue, sign-in, database start-up, matching a file to its book (`library.test.mjs`), looking inside a book before fetching it (`peek.test.mjs`), the EPUB reader (`epub.test.mjs`) and the generated service worker (`offline.test.mjs`). `test/helpers.mjs` holds the fixtures (temporary data folder, mock catalog server, fake SMTP server, tiny real EPUB/PDF/JPEG files, and `bookEpub()` for a complete EPUB with chapters and a cover). Nothing in them touches `data/` or the internet.

### Frontend (Vite + React 19 + TypeScript + Tailwind CSS v4 + Phosphor Icons)
* `src/App.tsx` — App shell (Tablet/Desktop left rail + Mobile sticky header & 5-tab fixed bottom nav), global state, acquisition queue polling, toasts. The current view lives in the URL hash (`#/library`), so reload and the back button keep their place. A book list that arrives while a change made on this device is still unanswered is dropped (`local`, `commitBooks`), so a background refresh never puts an older order back. The shelves are read again when someone returns to the page (`visibilitychange`) and when the server comes back after being out of reach.
* `src/api.ts` & `src/types.ts` — Typed REST client and domain models.
* `src/format.ts` — File-kind and file-size labels (`EPUB` / `PDF`), the accepted upload types and size, and error text shared by the views.
* `src/offline.ts` — The page's side of offline use. In a production build on HTTPS or `localhost` it registers the service worker, asks `/api/health` whether the server is there, and tells React whether the shelves on screen are a saved copy (`useOffline()`). Anywhere else it does nothing.
* `src/barcode.ts` — Barcode reading. Uses the browser's own `BarcodeDetector` where that can read EAN-13, otherwise the bundled `zxing-wasm` reader through `barcode-detector` (loaded on first use; its `.wasm` file is served from Folio's own `assets/`, never from a CDN). Accepts a code only if it is an ISBN (978/979 with a valid check digit), and searches a photo at three angles. When the bundled reader's files do not arrive it throws `ReaderNotLoaded`.
* `src/cover.ts` — Cover and cloth arithmetic: the 2:3 trimming frame with its pan and zoom limits, the canvas cut to a JPEG at most 800 px wide, the ten preset spine cloths, `clothFrom()` (any colour, deepened until the foil title stays readable on it) and `clothFromPicture()`.
* `src/shelfOrder.ts` — Drop arithmetic for the bookcase, free of React: whether a drop changes anything (`isRealMove`), and the new order and slot (`placeBeside`).
* `src/libraryList.ts` — Searching (accents and word order do not matter), sorting, and the series and tag filters of the Library.
* `src/duplicates.ts` — Whether a book is already in the library.
* `src/editions.ts` — Puts the copies of one book from several sources together and ranks them: a file of one's own, Standard Ebooks, the user's catalogs, Gutenberg, scans, then records without a file. Copies in another language than the browser's come later.
* `src/receipt.ts` — The lines of the receipt: kept in `localStorage`, matched to their job and book on every render.
* `src/dialog.ts` — `useDialogFocus()`: the keyboard moves into a dialog when it opens and back to the button that opened it when it closes.
* `src/components/Book3D.tsx` — Unified true-3D clothbound hardcover & spine-out bookcase volume. `slotProps` / `slotStyle` let the bookcase attach its drag handling to a spine's own button.
* `src/components/LibrarySlip.tsx` — The checkout slip, now a receipt that lies over every page. It comes up with the first download or uploaded file, grows a line per book with live progress, retries a failed one, sends everything unsent to the Kindle, folds down to a small tab, and is torn off with `Done` (the books stay). It hides while several books are being selected.
* `src/components/AddBookForm.tsx` — Add a physical book by ISBN (typed or scanned) or upload `.epub`/`.pdf`. Used by the Add page and, inside `AddBookModal.tsx`, by the barcode button in Dig.
* `src/components/BarcodeScanner.tsx` — The scanner inside the add form: live camera where the browser allows it (HTTPS or `localhost`), otherwise a photo of the barcode, with a plain sentence for every way the camera can be unavailable. When the reader's own files cannot be loaded (the server is out of reach, or it was upgraded while this page stayed open), it says so and offers `Reload Folio`.
* `src/components/EditBookSheet.tsx` — *Edit this book*: title, author, year, ISBN, pages, edition, shelf, spine cloth and cover on a live `<Book3D />`, saved together with one `PATCH`; a file is attached or replaced as soon as it is chosen; two-tap `Remove`. Boxes nobody has typed in follow the book when it changes underneath (a file that brings its own year, for instance).
* `src/components/CoverTrimmer.tsx` — The 2:3 trimming frame: drag, pinch, wheel, slider and arrow keys.
* `src/components/ReaderSheet.tsx` — The reader: chapter list, previous / next (also the arrow keys), text size, light or dark page, and the place kept on the server so that another device opens the book there. Source Serif with the book's italics. It can lie on top of the edit sheet.
* `src/components/BookText.tsx` — The text blocks and paper colours that the reader and the preview share.
* `src/components/BookPeek.tsx` — The popup over Dig and TBR: a book is picked up from the page (`Book3D` travels from its own place, which stays empty meanwhile), shows its description and copies, and its cover opens onto the first pages of the copy that is chosen. The book is laid out at its opened size and scaled down elsewhere, so the page's text is drawn sharp. `Book3D` takes `dims`, `open`, `lining` and `page` for this.
* `src/components/ResultActions.tsx` — Fetch, + TBR, progress, failure and the second-copy question for one search result, as links or as buttons. What it needs to know travels as one `Desk` object from `App.tsx`.
* `src/components/BatchBar.tsx` — What can be done to several selected books: send, move, remove.
* `src/components/DownloadBar.tsx`, `DigTabs.tsx` — A running download's progress; the Search / TBR switch in Dig.
* `src/components/ShelfDragLayer.tsx` — `@dnd-kit/core` over the Spine Shelf: a mouse or pen drags after 7 px, a finger after a 250 ms hold; a lifted copy of the spine follows the pointer and a marker shows where it will stand. Screen readers keep the `← Left` / `Right →` buttons.
* `src/views/JournalView.tsx` — *The folio journal* spread, interactive 3D spine turn, inline editable marginalia, horizontal waiting strip, and the links to preview, edit and download the book.
* `src/views/LibraryView.tsx` — Virtual home mirror with `3D Covers` ↔ wrapping `Spine Shelf` toggle, room creation, move-between-shelves, drag-and-drop and left/right shelf reordering, a two-tap `Remove` for the pulled book, removal of an empty shelf, and the links to preview and edit the pulled book.
* `src/views/DigView.tsx` — Live multi-directory search, dynamic source filter pills, live per-source telemetry, one entry per book as a grid or a list (`folio-dig-layout` in `localStorage`), the preview popup, one-click EPUB fetch, and Kindle Acquisition Ledger.
* `src/views/TbrView.tsx` — The to-be-read list (`#/tbr`), beside the search in Dig.
* `src/views/AddView.tsx` — The Add page (`#/add`; the former `#/slip` leads here): scan, type or upload one book after another, with the book shown beside the form and the ones just added below.
* `src/views/DirectoriesView.tsx` — Add/test/toggle/delete custom OPDS feeds, local folders, Shelfmark, Readarr + Kindle SMTP & CWA settings.

### Docker & PWA
* `Dockerfile` — Multi-stage `node:24-alpine` build + runtime, with a `HEALTHCHECK` on `/api/health`. The build stage needs `sw/` as well as `src/`.
* `docker-compose.yml` — Default stack (`folio` + `calibre-web-automated`), plus optional `--profile shelfmark` and `--profile arr` (`readarr` + `prowlarr`).
* `sw/service-worker.js` — The service worker's source. Pages, books and shelves are asked from the server first, and the saved copy is used only when the server gives no answer or stays silent (4 s, or 1 s shortly after a silence). Covers are served from the device at once and refreshed in the background (the 300 most recent are kept). Fingerprinted files under `assets/` never go stale. Only same-origin `GET`s are touched, and only `/api/books` and `/api/shelves` of the API are ever saved. A `401` erases the saved shelves and the saved covers, and hands the page load back to the browser, so its own sign-in prompt appears.
* `sw/build-plugin.mjs` — Vite plugin that writes `dist/sw.js` at build time, with the build's file list and a version taken from its content. The server sends `sw.js` with `Cache-Control: no-cache`, and with sign-in on it is not public.
* `public/manifest.webmanifest`, `public/icon.svg`, `public/icon-192.png`, `public/icon-512.png`, `public/icon-maskable-512.png`, `public/apple-touch-icon.png` — Installable iOS/Android PWA metadata. The PNGs are renders of `icon.svg` (iOS ignores an SVG touch icon, Android wants PNG sizes).
* `.env.example` & `README.md` — Environment template (sign-in, reverse proxy, Kindle mail, companion URLs) and the install guide (Docker, without Docker, upgrading, HTTPS, the home screen). `npm start` and `npm run dev` read `.env` as well (`--env-file-if-exists`).
* `.gitignore`, `.gitattributes`, `.dockerignore` — The folder is a git repository (branch `master`), pushed to the public GitHub repository `1ps3/folio`. `node_modules/`, `dist/`, `data/` and `.env` are not tracked, text is stored with LF line endings, and `design/` is stored byte for byte. The image build also leaves out `design/`, `docs/`, `test/` and `.git`. More than one session may be working in this folder at a time, so commit your own files by path rather than with `git add -A`.

---

## Local Commands (Windows PowerShell Note)
On this Windows host, PowerShell script policy blocks `npm.ps1`, so use **`npm.cmd`**:
```powershell
npm.cmd run typecheck
npm.cmd run build
npm.cmd test            # node --test; the tests use temporary folders, never data/
npm.cmd start           # serves built app + API at http://localhost:3000 (reads .env when there is one)
```
A running server keeps its old `server/` code until it is restarted, while `npm.cmd run build` replaces the `dist/` it serves at once. Restart it after a build so the page and the API match.

---

## Cleanup & Hardening List — Status
Where each item from the earlier handoffs stands now.

1. **Real camera barcode scanning — built.** `Scan` in the add form opens `BarcodeScanner.tsx`; a scanned ISBN is looked up at once. A browser gives a page the live camera only on HTTPS or `localhost`, so on a plain `http://` LAN address the scanner asks for a photo of the barcode instead, which works everywhere. Reading happens on the device (`src/barcode.ts`).
2. **Drag-and-drop shelf ordering — built** with `@dnd-kit/core` (`ShelfDragLayer.tsx`, `shelfOrder.ts`). The page reorders at once and then tells the server: `POST /api/books/:id/reorder` with `{ "position": n }` on the same shelf, `PATCH /api/books/:id` with `shelf_id` and `slot_index` for another shelf (possible under *All rooms* and *On Kindle*). If the server refuses, the books go back. `← Left` / `Right →` remain.
3. **Shelfmark & Readarr download actions — not implemented, on purpose.** Folio searches both, and acquiring one of their results shelves the metadata as a catalog record (job status `cataloged`, button `+ Add to Shelf →`); the download itself stays with those apps. The assistant doing these passes chose not to automate downloads through them. It is not a technical blocker.
4. **EPUB preview & edit-book sheet — built.** `Edit details` opens `EditBookSheet.tsx` (every field `PATCH /api/books/:id` accepts, the cover, the spine cloth, the file, `Remove`). `Read` opens `ReaderSheet.tsx`, fed by Folio's own reader in `server/epub.mjs` rather than `foliate-js`: it shows a book's text, not its pictures or styling, and in exchange no markup from a book ever reaches the page. A PDF opens in the browser's own reader.
5. **Security & robustness polish — done.**
   * Sign-in: set `FOLIO_PASSWORD` (and optionally `FOLIO_USER`). The browser asks once, then a signed, HttpOnly session cookie lasts 30 days. Twenty failures from one address lock that address out for ten minutes; behind a reverse proxy, `FOLIO_TRUST_PROXY` names the proxy so that the count is kept per visitor. `/api/health`, the manifest and the icons stay public.
   * A write that another website starts in the visitor's browser is refused (`Sec-Fetch-Site`, then `Origin` against the host). `FOLIO_ALLOWED_ORIGINS` lists extra origins for reverse proxies.
   * Outbound requests all go through `server/net.mjs`: private and reserved addresses are refused after DNS resolution and again on every redirect, with size and time caps. A home-network address is reachable only as the host of a directory the user added, and a directory's credentials go to its own origin only.
   * Uploads and downloads are judged by their first bytes (EPUB or PDF) and capped at 100 MB and 200 MB. Stored passwords and API keys leave the API masked.
   * A shelved book's cover is fetched once and served from `data/covers/`. Search-result artwork comes through `GET /api/search/cover`: the server fetches it, because Standard Ebooks refuses an image that another site's page asks for and a private OPDS catalog needs its password. That route fetches only links one of its own searches returned and passes on only real images (4 MB cap).
   * Cover cropping: any cover, fetched or chosen from the device, can be trimmed to the 2:3 book shape in the edit sheet (`CoverTrimmer.tsx`). The trimmed picture is redrawn on a canvas before it is sent, which also drops whatever a photo carried besides the picture (location, camera). `POST /api/books/:id/cover` accepts JPEG, PNG, WebP or GIF by their first bytes, up to 8 MB.
   * `npm.cmd test` runs 241 `node --test` cases.
6. **PWA service worker & offline shell — built** (`sw/`, `src/offline.ts`). It needs HTTPS or `localhost`, like the live camera. After one visit while connected, the app, the shelves and the covers already seen open without the server, marked `Offline · saved copy`; everything that changes the library still needs the server.

Also built: **a fetch or an upload fills in the book that is already shelved** instead of adding a second record (`findFilelessTwin()` in `server/library.mjs`, used by `runJob` in `server/acquire.mjs` and by the upload route). The upload route marks such an answer with `filled_existing: true`.

### Open Decisions & Known Gaps
* **Not exercised on real devices.** Everything above was driven in desktop Chrome, with a phone and a tablet emulated. Still unproven: a real phone camera and iOS Safari's handling of it, the browser's own `BarcodeDetector` (this machine's Chrome has none, so the bundled reader ran), HEIC photos, long-press dragging under a real finger, the service worker in Safari and Firefox, installing to a home screen, HTTPS behind a real reverse proxy or Tailscale Serve, and delivery through a real mail server (the tests use a local fake SMTP server).
* **The Docker image has never been built.** There is no Docker on the dev machine. The Dockerfile's steps were followed by hand with Node 24 on Windows instead: a clean `npm ci`, a build from only the files it copies, `npm ci --omit=dev`, a start with the environment Compose passes, and its health check. Alpine itself, and the Compose stack together with Calibre-Web-Automated, are unproven until the first `docker compose up -d --build`. `.github/workflows/ci.yml` is there to settle the first half on every push (the tests on Linux with Node 22.13 and 24, then the image built and started through Compose), but GitHub has not run it yet: on the first push it would not start the jobs, for a billing reason on the account ("recent account payments have failed or your spending limit needs to be increased"). So nothing in Folio has run on Linux so far. Checked by reading instead: every import and asset name matches its file's capitals, and no file is renamed from one mounted folder into another.
* **The reader shows text only.** Italics are kept, but no pictures and none of the book's other styling, and a chapter beyond the size limit stops with a note.
* **Reading on the Kindle is not tracked.** Amazon does not share the position, so Folio knows a place only for books read inside Folio.
* **An EPUB's year is its edition's date.** Many ebook files carry the year the ebook was made, not the year the novel first appeared. It only fills in a blank year, and `Edit details` changes it.
* **`Remove picture` returns a book to the stock jacket.** The jackets bundled for the eight sample books cannot be chosen again from the page once replaced.
* **A saved copy is erased when the device hears a `401`, not before.** A device that stays out of reach keeps showing its saved shelves and covers after its sign-in has run out, until it next reaches the server.
* **The sample library has no files.** Those eight books, like any book without one, say `No file yet` and offer `Find this book` (a Dig search for the title) in place of `Send to Kindle`. Fetching or uploading one of those titles now gives the sample book its file. `FOLIO_SEED_DEMO=false` starts with one empty shelf, on a fresh `data/` folder only.
* **No `Content-Security-Policy` or frame-blocking header.** Left off so a home dashboard can embed Folio in a frame. They would go beside the other response headers in `server/auth.mjs`.
* **Behind a reverse proxy the lockout counts the proxy's address until `FOLIO_TRUST_PROXY` names that proxy.** Without the setting, twenty bad guesses block new sign-ins through the proxy for ten minutes (people already signed in are not affected). With it, whoever connects from a listed address is believed about the visitor's address, so a listed range should hold nothing but the proxy.
