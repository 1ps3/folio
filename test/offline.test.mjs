// What the server and the build must get right for the service worker. What the
// worker does once a browser runs it needs a browser, so it is not covered here.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import vm from 'node:vm';
import { removeDir, useTempDataDir } from './helpers.mjs';

const dataDir = useTempDataDir();
const distDir = path.join(dataDir, 'dist');
fs.mkdirSync(path.join(distDir, 'assets'), { recursive: true });
fs.writeFileSync(
  path.join(distDir, 'index.html'),
  `<!doctype html>
<link rel="manifest" href="/manifest.webmanifest" />
<link rel="icon" href="/icon.svg" />
<script type="module" crossorigin src="/assets/index-abc.js"></script>
<link rel="modulepreload" crossorigin href="/assets/vendor-abc.js">
<link rel="stylesheet" crossorigin href="/assets/index-abc.css">`
);
fs.writeFileSync(path.join(distDir, 'manifest.webmanifest'), '{"icons":[{"src":"/icon.svg"},{"src":"/icon-192.png"}]}');
fs.writeFileSync(path.join(distDir, 'icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
fs.writeFileSync(path.join(distDir, 'icon-192.png'), 'png');
for (const name of ['index-abc.js', 'vendor-abc.js', 'index-abc.css', 'lazy-abc.js', 'reader-abc.wasm', 'geist-abc.woff2']) {
  fs.writeFileSync(path.join(distDir, 'assets', name), name);
}

const { buildApp } = await import('../server/app.mjs');
const { closeDb } = await import('../server/db.mjs');
const { serviceWorker } = await import('../sw/build-plugin.mjs');

const root = path.join(import.meta.dirname, '..');

/** Runs the plugin on the pretend build above and returns what it wrote. */
function writeWorker() {
  const plugin = serviceWorker();
  plugin.configResolved({ root });
  plugin.writeBundle({ dir: distDir });
  const code = fs.readFileSync(path.join(distDir, 'sw.js'), 'utf8');
  return { code, build: JSON.parse(/^const BUILD = (\{.*\});$/m.exec(code)[1]) };
}

after(() => {
  closeDb();
  removeDir(dataDir);
});

describe('the generated service worker', () => {
  test('it saves what the page needs to start, and only lists the rest', () => {
    const { build } = writeWorker();
    assert.deepEqual(build.shell, ['/', '/assets/index-abc.js', '/assets/vendor-abc.js', '/assets/index-abc.css']);
    assert.deepEqual(build.extras, ['/manifest.webmanifest', '/icon.svg', '/icon-192.png']);
    assert.equal(build.assets.length, 6);
    assert.ok(build.assets.includes('/assets/reader-abc.wasm'));
  });

  test('its version follows the content of the build', () => {
    const first = writeWorker();
    assert.equal(writeWorker().code, first.code, 'the same build gives the same worker');
    fs.writeFileSync(path.join(distDir, 'icon-192.png'), 'another png');
    assert.notEqual(writeWorker().build.version, first.build.version);
  });
});

describe('serving the service worker', () => {
  test('the browser is told to check for a new one every time', async (t) => {
    writeWorker();
    const app = await buildApp({ logLevel: 'silent', distDir, auth: { username: 'folio', password: '' } });
    t.after(() => app.close());
    const res = await app.inject('/sw.js');
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers['cache-control'], 'no-cache');
    assert.match(res.headers['content-type'], /javascript/);
    const asset = await app.inject('/assets/index-abc.js');
    assert.match(asset.headers['cache-control'], /immutable/, 'fingerprinted files are still kept for good');
  });

  test('with sign-in on it is not public', async (t) => {
    const app = await buildApp({ logLevel: 'silent', distDir, auth: { username: 'folio', password: 'correct horse' } });
    t.after(() => app.close());
    assert.equal((await app.inject('/sw.js')).statusCode, 401);
  });
});

/** Minimal in-memory Service Worker harness for verifying fetch/activate cache policies. */
function runWorkerSandbox(code, fetchImpl) {
  const origin = 'https://folio.test';
  const listeners = new Map();
  const stores = new Map();

  const normalizeKey = (req) => new URL(typeof req === 'string' ? req : req.url, origin).href;
  const openCache = (name) => {
    if (!stores.has(name)) stores.set(name, new Map());
    const map = stores.get(name);
    return {
      async put(req, res) {
        map.set(normalizeKey(req), res);
      },
      async match(req) {
        const hit = map.get(normalizeKey(req));
        return hit ? hit.clone() : undefined;
      },
      async keys() {
        return Array.from(map.keys()).map((url) => ({ url }));
      },
      async delete(req) {
        return map.delete(normalizeKey(req));
      }
    };
  };

  const caches = {
    async open(name) {
      return openCache(name);
    },
    async keys() {
      return Array.from(stores.keys());
    },
    async delete(name) {
      return stores.delete(name);
    }
  };

  const self = {
    location: { origin },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    clients: {
      async claim() {},
      async matchAll() {
        return [];
      },
      async get() {
        return null;
      }
    },
    async skipWaiting() {}
  };

  const context = vm.createContext({
    self,
    caches,
    fetch: fetchImpl,
    URL,
    Headers,
    Response,
    AbortController,
    performance,
    setTimeout,
    clearTimeout
  });
  vm.runInContext(code, context);

  return {
    stores,
    async dispatchFetch(pathname, { method = 'GET', mode = 'cors', headers = {} } = {}) {
      const waited = [];
      let responded;
      const event = {
        request: {
          url: `${origin}${pathname}`,
          method,
          mode,
          keepalive: false,
          headers: new Headers(headers)
        },
        clientId: 'client-1',
        respondWith(promise) {
          responded = Promise.resolve(promise);
        },
        waitUntil(promise) {
          waited.push(Promise.resolve(promise));
        }
      };
      for (const fn of listeners.get('fetch') || []) fn(event);
      const response = responded ? await responded : undefined;
      await Promise.all(waited);
      return response;
    },
    async dispatchActivate() {
      const waited = [];
      const event = {
        waitUntil(promise) {
          waited.push(Promise.resolve(promise));
        }
      };
      for (const fn of listeners.get('activate') || []) fn(event);
      await Promise.all(waited);
    }
  };
}

function basicResponse(body, contentType, status = 200) {
  const make = () => ({
    status,
    statusText: status === 200 ? 'OK' : 'Error',
    type: 'basic',
    redirected: false,
    headers: new Headers({ 'content-type': contentType }),
    body,
    clone: make,
    async text() {
      return body;
    }
  });
  return make();
}

describe('service worker sound asset caching', () => {
  test('caches /sounds/* audio responses in ASSET_CACHE, preserves them on activate, and leaves BUILD.extras untouched', async () => {
    fs.mkdirSync(path.join(distDir, 'sounds'), { recursive: true });
    fs.writeFileSync(path.join(distDir, 'sounds', 'paper-rip.mp3'), 'mp3-bytes');
    fs.writeFileSync(path.join(distDir, 'sounds', 'book-open.wav'), 'wav-bytes');

    const { code, build } = writeWorker();
    assert.deepEqual(build.extras, ['/manifest.webmanifest', '/icon.svg', '/icon-192.png']);
    assert.ok(!build.extras.some((p) => p.startsWith('/sounds/')), 'BUILD.extras does not include /sounds/*');

    let offline = false;
    let networkCalls = 0;
    const sw = runWorkerSandbox(code, async (input) => {
      networkCalls += 1;
      if (offline) throw new TypeError('network unreachable');
      const pathname = new URL(typeof input === 'string' ? input : input.url, 'https://folio.test').pathname;
      if (pathname === '/sounds/paper-rip.mp3') return basicResponse('mp3-bytes', 'audio/mpeg');
      if (pathname === '/sounds/book-open.wav') return basicResponse('wav-bytes', 'audio/wav');
      if (pathname === '/sounds/gateway.wav') return basicResponse('<html>login</html>', 'text/html');
      return basicResponse('not found', 'text/plain', 404);
    });

    const mp3Res = await sw.dispatchFetch('/sounds/paper-rip.mp3');
    assert.equal(mp3Res.status, 200);
    assert.equal(mp3Res.headers.get('content-type'), 'audio/mpeg');

    const wavRes = await sw.dispatchFetch('/sounds/book-open.wav');
    assert.equal(wavRes.status, 200);
    assert.equal(wavRes.headers.get('content-type'), 'audio/wav');

    // A non-audio gateway page at /sounds/* must not poison ASSET_CACHE.
    await sw.dispatchFetch('/sounds/gateway.wav');

    const assetStore = sw.stores.get('folio-assets');
    assert.ok(assetStore?.has('https://folio.test/sounds/paper-rip.mp3'), 'mp3 cached in folio-assets');
    assert.ok(assetStore?.has('https://folio.test/sounds/book-open.wav'), 'wav cached in folio-assets');
    assert.ok(!assetStore?.has('https://folio.test/sounds/gateway.wav'), 'text/html rejected by isAssetType');

    // Offline replay is served straight from ASSET_CACHE without hitting the network.
    offline = true;
    const callsBeforeOffline = networkCalls;
    const cachedMp3 = await sw.dispatchFetch('/sounds/paper-rip.mp3');
    assert.equal(cachedMp3.status, 200);
    assert.equal(await cachedMp3.text(), 'mp3-bytes');
    assert.equal(networkCalls, callsBeforeOffline);

    // Activate prunes stale /assets/* entries while keeping current BUILD.assets and /sounds/*.
    assetStore.set('https://folio.test/assets/index-abc.js', basicResponse('js', 'application/javascript'));
    assetStore.set('https://folio.test/assets/stale-old.js', basicResponse('old', 'application/javascript'));

    await sw.dispatchActivate();

    assert.ok(assetStore.has('https://folio.test/assets/index-abc.js'), 'current build asset preserved');
    assert.ok(!assetStore.has('https://folio.test/assets/stale-old.js'), 'stale build asset pruned');
    assert.ok(assetStore.has('https://folio.test/sounds/paper-rip.mp3'), 'cached mp3 preserved across activate');
    assert.ok(assetStore.has('https://folio.test/sounds/book-open.wav'), 'cached wav preserved across activate');
  });
});
