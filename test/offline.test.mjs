// What the server and the build must get right for the service worker. What the
// worker does once a browser runs it needs a browser, so it is not covered here.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, describe, test } from 'node:test';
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
