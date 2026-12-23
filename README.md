# folio — Self-Hosted Editorial Library & Kindle Hub

A personal book library, virtual home bookshelf mirror, multi-directory EPUB discovery portal, and Send-to-Kindle app built for home servers, tablets, and phones (installable PWA).

![The folio journal — editorial book spread with 3D clothbound cover and inline marginalia](docs/screenshots/journal.png)

<table>
  <tr>
    <td width="50%">
      <img src="docs/screenshots/library-spines.png" alt="Virtual Spine Shelf bookcase with pulled volume and focal 3D inspector" />
      <br /><sub><strong>Spine Shelf</strong> — virtual walnut bookcase with drag-and-drop shelf ordering</sub>
    </td>
    <td width="50%">
      <img src="docs/screenshots/library-covers.png" alt="3D Covers library grid view" />
      <br /><sub><strong>3D Covers</strong> — filter by room, series, tags, or Kindle sync status</sub>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="docs/screenshots/dig.png" alt="Dig next multi-directory EPUB search and Kindle acquisition ledger" />
      <br /><sub><strong>Dig next</strong> — parallel search across public directories, custom OPDS, and local folders</sub>
    </td>
    <td width="50%">
      <img src="docs/screenshots/book-peek.png" alt="Look inside a book's opening pages before fetching" />
      <br /><sub><strong>Look inside</strong> — open a copy to read its first pages before downloading</sub>
    </td>
  </tr>
</table>

## Install

Folio is one small web server that keeps everything in one folder. Install it on a machine that stays on, then open it from any phone, tablet or computer on your network.

### With Docker (recommended for a home server)

Needs `git` and Docker with the Compose plugin (`docker compose version` prints a version number).

```bash
git clone https://github.com/1ps3/folio.git
cd folio
cp .env.example .env    # the settings; every one of them is optional
docker compose up -d --build
```

The first start builds Folio's image, which takes a few minutes. Then open `http://<server-address>:3000`.

* **What starts:** Folio on port 3000 and Calibre-Web-Automated on port 8083. For Folio alone, run `docker compose up -d --build folio`. Sending to a Kindle then needs the e-mail settings, because nothing is watching the ingest folder.
* **Where the library lives:** everything Folio stores is in `./data`, beside `docker-compose.yml` (the `folio.db` library, `epubs/`, cached `covers/`, the `watch/` folder and `cwa-ingest/`). Backing up that one folder backs up the library, and copying it to another machine moves the library there. Stop Folio first (`docker compose stop folio`) so that the copy is complete.
* **The first start shelves eight sample classics.** Set `FOLIO_SEED_DEMO=false` in `.env` beforehand to begin with one empty shelf instead.
* **Day to day:** the containers start again with Docker after a reboot. `docker compose logs -f folio` shows what Folio is doing. `docker compose down` stops everything and leaves `./data` alone.

Without git on the server, copy this folder there instead. `node_modules/` and `dist/` are rebuilt on the server, and `data/` only has to come along if the library should.

#### Prebuilt image (`ghcr.io`) & Unraid

Prebuilt multi-arch images (`linux/amd64`, `linux/arm64`) are published to GitHub Container Registry on every push to `master`:

```bash
docker run -d --name folio \
  -p 3000:3000 \
  -v ./data:/data \
  -v ./watch:/watch \
  --restart unless-stopped \
  ghcr.io/1ps3/folio:latest
```

An Unraid Community Applications template lives at [1ps3/unraid-templates](https://github.com/1ps3/unraid-templates).

#### Optional companion profiles

You **do not** need Docker profiles to add extra public or custom OPDS book directories—add those anytime right inside **Folio → Directories**.

Use Docker profiles only when you also want to spin up optional download containers alongside Folio:

```bash
# Add Shelfmark (http://shelfmark:8084)
docker compose --profile shelfmark up -d

# Add Readarr + Prowlarr (http://readarr:8787, http://prowlarr:9696)
docker compose --profile arr up -d
```

Shelfmark and Readarr results are catalog records: choosing one adds the book to your shelf, and the download itself stays with that app.

### Without Docker

Needs Node 22.13 or newer (the server uses the built-in `node:sqlite`).

```bash
git clone https://github.com/1ps3/folio.git
cd folio
cp .env.example .env    # optional
npm install
npm run build
npm start
```

Open `http://localhost:3000` on that machine, or `http://<its-address>:3000` from another device. `npm start` reads the same `.env`, and `FOLIO_PORT` in it changes the port. The library is kept in `./data`.

Folio runs for as long as that terminal stays open. On a server, start it from whatever keeps services running there (a systemd unit, pm2, a scheduled task).

On Windows PowerShell, script policy may block `npm`; use `npm.cmd` instead (`npm.cmd run build`), and `copy` in place of `cp`.

### Upgrading

```bash
git pull
docker compose up -d --build
```

Without Docker: `git pull`, `npm install`, `npm run build`, then stop Folio and start it again. Either way `./data` is left as it is. Reload Folio on each device afterwards; a page that stayed open through the upgrade is still the old version until then.

### HTTPS, for the camera and for offline use

Over a plain `http://` address Folio works, apart from two things that browsers allow only over HTTPS: the live barcode camera (Folio asks for a photo of the barcode instead) and opening Folio while the server is out of reach. HTTPS also keeps the sign-in password private on its way. Two common ways to get it:

* **Tailscale Serve**, if the server and your devices are on your own Tailscale network. It needs no domain and no open port, and only devices on that network can reach it. On the server, run `tailscale serve --bg 3000` and open the `https://<machine>.<tailnet>.ts.net` address it prints. The first time, it asks you to turn on HTTPS certificates for the tailnet (in the admin console under **DNS**, with MagicDNS on).
* **A reverse proxy** such as Caddy, Nginx Proxy Manager or Traefik, pointed at `http://<server-address>:3000`.

Either one is a reverse proxy in front of Folio, so set `FOLIO_TRUST_PROXY` as described under [Behind a reverse proxy](#behind-a-reverse-proxy). Set `FOLIO_PASSWORD` before Folio can be reached from outside your home.

### On a phone or tablet

Open Folio's address in the browser and add it to the home screen:

* **iPhone and iPad (Safari):** the Share button, then **Add to Home Screen**.
* **Android (Chrome):** the ⋮ menu, then **Add to Home screen** or **Install app**.

Folio then opens from its own icon. What it can do without the server is described under [Offline and the home screen](#offline-and-the-home-screen).

## Configuration (`.env`)

Every value is optional. The file is read when Folio starts, so start it again after a change (`docker compose up -d`, or stop and `npm start`).

| Variable | What it does |
| --- | --- |
| `FOLIO_PORT` | Port Folio is reached on (default `3000`). |
| `FOLIO_PASSWORD` | Turns sign-in on. Empty (the default) leaves Folio open to anyone who can reach it. |
| `FOLIO_USER` | Sign-in name (default `folio`). |
| `FOLIO_TRUST_PROXY` | Only behind a reverse proxy: the address it connects from, so that failed sign-ins are counted per visitor. See [Behind a reverse proxy](#behind-a-reverse-proxy). |
| `FOLIO_ALLOWED_ORIGINS` | Only for a reverse proxy that does not pass the `Host` header through: comma-separated public addresses, e.g. `https://books.example.com`. |
| `FOLIO_SEED_DEMO` | `false` starts with one empty shelf instead of the sample library. Read on the first start only. |
| `KINDLE_EMAIL`, `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM` | Send-to-Kindle by email. They fill in settings that are still blank; what you save under **Directories** wins. |
| `SHELFMARK_URL`, `SHELFMARK_API_KEY`, `READARR_URL`, `READARR_API_KEY` | Registered as search directories on the first start. Later changes are made under **Directories**. |
| `CWA_PORT`, `PUID`, `PGID`, `TZ` | For the companion containers rather than for Folio: Calibre-Web-Automated's port, the user their files are written as, and their time zone. |

Running without Docker, the server also reads `PORT` (which wins over `FOLIO_PORT`), `HOST` (default `0.0.0.0`, every address of the machine; `127.0.0.1` keeps Folio to the machine itself), `DATA_DIR`, `WATCH_DIR`, `CWA_INGEST_DIR` and `LOG_LEVEL` (default `warn`). A variable that is already set in the environment wins over the same name in `.env`.

### Sign-in

Set `FOLIO_PASSWORD` before exposing Folio beyond your home network (Tailscale, a reverse proxy, a port forward). The browser shows its own name-and-password prompt, and a device stays signed in for 30 days. Use a real password rather than a short PIN: twenty wrong guesses from one address lock that address out for ten minutes, and nothing more than that slows a guesser down. Over plain `http://` the password crosses the network unencrypted, so put [HTTPS](#https-for-the-camera-and-for-offline-use) in front of Folio when it leaves the house.

### Behind a reverse proxy

Folio refuses changes that another website tries to make through your browser. Behind a reverse proxy this works as long as the proxy forwards the original `Host` header (or sets `X-Forwarded-Host`); if it cannot, list the public address in `FOLIO_ALLOWED_ORIGINS`. Tailscale Serve, Caddy, Traefik and Nginx Proxy Manager forward it without being asked.

To Folio, every visitor behind a proxy seems to come from the proxy's address. With sign-in on, the lockout then counts everyone together: twenty wrong guesses by anyone keep everybody who is not yet signed in out for ten minutes. `FOLIO_TRUST_PROXY` names the address the proxy connects from, and Folio then takes that proxy's word for each visitor's own address.

| Where the proxy runs | `FOLIO_TRUST_PROXY` |
| --- | --- |
| On the same machine as Folio, which runs without Docker | `loopback` |
| In front of Folio in Docker, on the host or in another container | `172.16.0.0/12`, which covers the networks Docker creates by default (`docker network inspect folio_default` shows yours) |
| On another machine | that machine's address, for example `192.168.1.5` |

Several entries are separated by commas. List only your proxy: whoever connects from a listed address is believed about who the visitor is. A count of proxies, or `true`, is not accepted, and Folio then stops at start-up with a sentence that says so.

### Sending to a Kindle

* **By email:** fill in the Kindle address and the SMTP details of a mail account under **Directories** (or in `.env`). Amazon's side is under *Manage Your Content and Devices → Preferences → Personal Document Settings*: that page shows the Kindle's own `@kindle.com` address, and the address Folio sends from has to be on its *Approved Personal Document E-mail List*. Amazon accepts files up to 50 MB. With a Gmail account the SMTP details are `smtp.gmail.com`, port `587`, your address, and an app password rather than your usual one.
* **Without email:** with the Docker setup, or an ingest folder set under **Directories**, Folio copies the file into Calibre-Web-Automated's ingest folder and CWA takes it from there. With neither, **Send to Kindle** says that it is not set up yet.

Every book Folio fetches is also copied into that ingest folder, so it shows up in Calibre-Web-Automated as well.

### Search directories

Standard Ebooks, Project Gutenberg, OpenLibrary and the server's `watch/` folder are built in. Custom OPDS catalogs and extra folders are added under **Directories**. A catalog on your own network (for example `http://calibre-web-automated:8083/opds`) can be reached once you have added it there; other private addresses are refused.

Cover art in search results is fetched by the Folio server rather than by your phone or browser. Standard Ebooks refuses images that another site's page asks for, and a password-protected catalog only knows the server. Folio fetches only the covers its own searches returned.

## Your Shelves

### Adding books

The **Add** page scans, looks up or uploads one book after another. The barcode button in **Dig next** opens the same form.

* **By ISBN:** type the number, or press **Scan** and point the camera at the barcode on the back cover. The barcode is read on your device, and no picture leaves it. Browsers give a page the live camera only over HTTPS or on `localhost`, so on a plain `http://` address the scanner asks for a photo of the barcode instead. That works everywhere.
* **By file:** upload an EPUB or PDF, or fetch one under **Dig next**, which also lists the files in the server's `watch/` folder. What an EPUB says about itself (title, author, year, ISBN, cover) fills in whatever you leave blank.
* **A file goes to the book it belongs to.** When a book already stands on a shelf without a file (one you added by ISBN, say) and a file for it arrives, Folio attaches the file to that book instead of shelving a second copy. The two match when they share an ISBN, or a title and an author. The book keeps its shelf, its note and its cover. A blank year or ISBN is filled in, and a stand-in cover gives way to the real one.
* **The receipt.** Every download and every uploaded file adds a line to a small receipt in the corner. From there you can watch the progress, try a failed download again, and send everything on it to your Kindle at once. **Done** puts it away; the books stay on your shelf.
* **TBR** (to be read): **+ TBR** on a search result saves it without downloading it. The list is beside the search in **Dig next**.
* **Look inside first.** Click a book in **Dig next** to pick it up: you see what it is about and every copy your sources have, the best one first. Choose a copy and the book opens on its first pages. Folio reads only the part it needs and keeps nothing until you press **Get this copy**. PDFs cannot be looked into. The results can be shown as a grid or as a list.

### Reading, editing and arranging

* **Edit details** (in the journal, and under a pulled book in the library) changes the title, author, year, ISBN, page count, edition and shelf, picks the cloth of the spine, and replaces the cover with a picture from your device, which you first trim to the shape of a book. It is also where a book gets its file, or a new one.
* **Read** opens an EPUB in Folio: chapter by chapter, with a text size and a light or dark page of your choice. It opens where you left off, on any device. It shows the text without the book's pictures.
* **Select** in the library sends, moves or removes several books at once. **Series** and **tags** are set under *Edit details* and become filters above the shelves.
* **PDF:** a PDF opens in the browser's own reader.
* **Drag a spine** on the Spine Shelf to move it. With a mouse, just drag; on a touch screen, hold the spine for a moment first. Under *All rooms* a book can be dropped onto another shelf. The `← Left` / `Right →` buttons and the *Move to* list do the same without dragging.

### Offline and the home screen

Folio can be installed to the home screen of a phone or tablet. Over HTTPS (or on `localhost`) it also opens when the server is out of reach: after one visit while connected, the app, your shelves and the 300 covers you saw most recently are kept on the device, and Folio marks them **Offline · saved copy**. The saved copy is for looking. Adding, editing, reading, fetching and sending need the server, and Folio reads the shelves again as soon as the server answers. Over plain `http://` on a network address browsers allow none of this, and Folio needs the server every time, as before.

With sign-in on, the saved shelves and covers are erased from a device as soon as the server asks it to sign in again.

HTTPS is what turns on both live scanning and offline use on a phone (see [HTTPS, for the camera and for offline use](#https-for-the-camera-and-for-offline-use)). After an upgrade, reloading Folio while the server is reachable shows the new version. A scanner that says it could not be loaded is asking for the same thing, and offers a **Reload Folio** button.

## Development

Needs Node 22.13 or newer, and `npm install` once.

```bash
npm run dev        # API on :3000 plus Vite with hot reload on http://127.0.0.1:5173
npm run typecheck  # TypeScript, strict
npm test           # tests (node --test); they use temporary folders, never ./data
npm run build      # writes dist/, the page that npm start serves
```

The server only picks up changes under `server/` when it is restarted. `npm run build` rewrites `dist/`, which a running server serves straight away, so restart it after a build that changed both.
