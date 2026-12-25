// The outbound-request policy: what Folio will and will not fetch on someone's behalf.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { after, before, describe, test } from 'node:test';
import { mockUpstream } from './helpers.mjs';
import { classifyAddress, downloadToFile, fetchBuffer, fetchJson, fetchText, isForbiddenLiteral, parseHttpUrl } from '../server/net.mjs';

const loopbackOk = { allowPrivateHost: (host) => host === '127.0.0.1' };

describe('address classes', () => {
  test('public, private and never-reachable addresses', () => {
    for (const ip of ['8.8.8.8', '1.1.1.1', '172.32.0.1', '2606:4700::1111', '::ffff:8.8.8.8']) {
      assert.equal(classifyAddress(ip), 'public', ip);
    }
    for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.9', '192.168.1.10', '100.100.1.1', '::1', 'fd12::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1']) {
      assert.equal(classifyAddress(ip), 'private', ip);
    }
    for (const ip of [
      '169.254.169.254', '0.0.0.0', '224.0.0.1', '255.255.255.255', '::', 'fe80::1', 'ff02::1',
      '::ffff:169.254.169.254', '64:ff9b::169.254.169.254', '64:ff9b:1::10.0.0.1',
      '::ffff:0:127.0.0.1', '::127.0.0.1', '2002:7f00:1::', 'fec0::1', '100::1', '2001:db8::1',
      '192.88.99.1', '192.0.2.1', '198.18.0.1', '203.0.113.1',
      '2001::1', '2001:2::1', '2001:10::1', '2001:20::1', '2001:30::1',
      '3fff::1', '5f00::1', '100:0:0:1::1',
      'not-an-ip', ''
    ]) {
      assert.equal(classifyAddress(ip), 'blocked', ip);
    }
  });

  test('odd spellings of loopback still read as loopback', () => {
    for (const raw of ['http://2130706433/', 'http://0x7f.1/', 'http://017700000001/', 'http://127.1/', 'http://[::ffff:7f00:1]/']) {
      assert.equal(isForbiddenLiteral(parseHttpUrl(raw), false), true, raw);
    }
    assert.equal(isForbiddenLiteral(parseHttpUrl('http://127.0.0.1/'), true), false);
    assert.equal(isForbiddenLiteral(parseHttpUrl('http://169.254.169.254/'), true), true, 'link-local is never allowed');
    assert.equal(isForbiddenLiteral(parseHttpUrl('https://example.org/'), false), false, 'names are judged when they resolve');
  });
});

describe('URL vetting', () => {
  test('only http and https', () => {
    for (const raw of ['ftp://example.org/a.epub', 'file:///etc/passwd', 'javascript:alert(1)', 'data:text/plain,hi', 'not a url']) {
      assert.throws(() => parseHttpUrl(raw), { name: 'UserError' }, raw);
    }
    assert.equal(parseHttpUrl(' https://example.org/a b ').href, 'https://example.org/a%20b');
  });

  test('credentials in the URL are dropped', () => {
    const url = parseHttpUrl('https://user:secret@example.org/feed');
    assert.equal(url.username, '');
    assert.equal(url.password, '');
    assert.equal(url.href, 'https://example.org/feed');
  });
});

describe('fetching', () => {
  let a;
  let b;
  let tmp;

  before(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'folio-net-'));
    b = await mockUpstream((req, res) => {
      res.setHeader('content-type', 'text/plain');
      res.end(`b saw auth: ${req.headers.authorization || 'none'}`);
    });
    a = await mockUpstream((req, res, url) => {
      if (url.pathname === '/json') {
        res.setHeader('content-type', 'application/json');
        return res.end(JSON.stringify({ ok: true, auth: req.headers.authorization || null }));
      }
      if (url.pathname === '/not-json') return res.end('<html>nope</html>');
      if (url.pathname === '/big') return res.end(Buffer.alloc(64 * 1024, 0x61));
      if (url.pathname === '/missing') {
        res.statusCode = 404;
        return res.end('gone');
      }
      if (url.pathname === '/slow') return undefined; // never answers
      if (url.pathname === '/hop') {
        res.statusCode = 302;
        res.setHeader('location', '/json');
        return res.end();
      }
      if (url.pathname === '/hop-stalled') {
        res.writeHead(302, { location: '/json', 'content-type': 'text/plain' });
        res.write('redirecting...');
        return undefined; // intentionally never calls res.end()
      }
      if (url.pathname === '/to-b') {
        res.statusCode = 302;
        res.setHeader('location', `${b.origin}/landing`);
        return res.end();
      }
      if (url.pathname === '/to-metadata') {
        res.statusCode = 302;
        res.setHeader('location', 'http://169.254.169.254/latest/meta-data/');
        return res.end();
      }
      if (url.pathname === '/loop') {
        res.statusCode = 302;
        res.setHeader('location', '/loop');
        return res.end();
      }
      if (url.pathname === '/file.epub') {
        res.setHeader('content-type', 'application/epub+zip');
        return res.end(Buffer.alloc(30000, 0x50));
      }
      if (url.pathname === '/gzip-flood') {
        res.setHeader('content-encoding', 'gzip');
        res.setHeader('content-type', 'text/plain');
        const emptyMember = zlib.gzipSync(Buffer.alloc(0)); // 20 bytes -> 0 decompressed bytes
        return res.end(Buffer.concat(Array(5000).fill(emptyMember))); // 100 KB wire, 0 bytes decoded
      }
      res.statusCode = 404;
      return res.end();
    });
  });

  after(async () => {
    await a.close();
    await b.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  test('a home-network address is refused unless the caller allows that host', async () => {
    await assert.rejects(fetchText(`${a.origin}/json`), { name: 'UserError', message: /private or reserved network/ });
    await assert.rejects(fetchText(`http://localhost:${a.port}/json`), { name: 'UserError' });
    const { json } = await fetchJson(`${a.origin}/json`, loopbackOk);
    assert.deepEqual(json, { ok: true, auth: null });
  });

  test('a redirect is followed and re-checked on every hop', async () => {
    const hop = await fetchJson(`${a.origin}/hop`, loopbackOk);
    assert.equal(hop.url, `${a.origin}/json`);
    assert.equal(hop.json.ok, true);
    const stalled = await fetchJson(`${a.origin}/hop-stalled`, loopbackOk);
    assert.equal(stalled.url, `${a.origin}/json`);
    assert.equal(stalled.json.ok, true);
    await assert.rejects(fetchText(`${a.origin}/to-metadata`, loopbackOk), { name: 'UserError', message: /169\.254\.169\.254/ });
    await assert.rejects(fetchText(`${a.origin}/loop`, loopbackOk), /redirected too many times/);
  });

  test('credentials stay on the origin they were meant for', async () => {
    const secret = { Authorization: 'Basic c2VjcmV0' };
    const same = await fetchJson(`${a.origin}/hop`, { ...loopbackOk, authHeaders: secret });
    assert.equal(same.json.auth, 'Basic c2VjcmV0', 'kept across a same-origin redirect');

    const crossed = await fetchText(`${a.origin}/to-b`, { ...loopbackOk, authHeaders: secret });
    assert.equal(crossed.text, 'b saw auth: none', 'dropped when the redirect leaves the origin');

    // The function form is asked on every hop, so a hop that lands on the right origin signs in.
    const onlyB = (url) => (url.origin === b.origin ? secret : {});
    const landed = await fetchText(`${a.origin}/to-b`, { ...loopbackOk, authHeaders: onlyB });
    assert.equal(landed.text, 'b saw auth: Basic c2VjcmV0');
    assert.equal(a.requests.at(-1).headers.authorization, undefined, 'the first hop was not that origin');
  });

  test('errors are reported plainly', async () => {
    await assert.rejects(fetchText(`${a.origin}/missing`, loopbackOk), /HTTP 404/);
    await assert.rejects(fetchJson(`${a.origin}/not-json`, loopbackOk), /did not return valid JSON/);
    await assert.rejects(fetchBuffer(`${a.origin}/big`, { ...loopbackOk, maxBytes: 1024 }), { name: 'UserError', message: /larger than/ });
    await assert.rejects(fetchText(`${a.origin}/slow`, { ...loopbackOk, timeoutMs: 300 }), /did not respond/);
    await assert.rejects(fetchText('http://127.0.0.1:1/', loopbackOk), /refused the connection|closed the connection|did not respond/);
  });

  test('bounds compressed wire bytes even when decompression emits zero bytes', async () => {
    await assert.rejects(
      fetchBuffer(`${a.origin}/gzip-flood`, { ...loopbackOk, maxBytes: 1024 }),
      { name: 'UserError', message: /larger than/ }
    );
  });

  test('downloads are written to disk and capped', async () => {
    const dest = path.join(tmp, 'book.part');
    const done = await downloadToFile(`${a.origin}/file.epub`, dest, loopbackOk);
    assert.equal(done.bytes, 30000);
    assert.match(done.contentType, /epub/);
    assert.equal(fs.statSync(dest).size, 30000);

    const tooBig = path.join(tmp, 'big.part');
    await assert.rejects(downloadToFile(`${a.origin}/file.epub`, tooBig, { ...loopbackOk, maxBytes: 1000 }), { name: 'UserError' });
    assert.equal(fs.existsSync(tooBig), false, 'the partial file is removed');

    await assert.rejects(downloadToFile(`${a.origin}/missing`, tooBig, loopbackOk), /HTTP 404/);
  });
});
