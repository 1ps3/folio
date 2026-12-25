// The optional sign-in and the guard against writes triggered by other websites.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { removeDir, useTempDataDir } from './helpers.mjs';

const dataDir = useTempDataDir();
const distDir = path.join(dataDir, 'dist');
fs.mkdirSync(distDir, { recursive: true });
fs.writeFileSync(path.join(distDir, 'index.html'), '<!doctype html><title>folio</title>');
fs.writeFileSync(path.join(distDir, 'manifest.webmanifest'), '{"name":"Folio"}');
fs.writeFileSync(path.join(distDir, 'icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');

const { buildApp } = await import('../server/app.mjs');
const { closeDb } = await import('../server/db.mjs');
const { failureKey, isCrossSiteWrite, parseAllowedOrigins, parseTrustProxy } = await import('../server/auth.mjs');

const basic = (user, pass) => `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;
const cookieOf = (res) => String(res.headers['set-cookie'] || '').split(';')[0];

after(() => {
  closeDb();
  removeDir(dataDir);
});

describe('writes started by another website', () => {
  const post = (headers) => ({ method: 'POST', headers: { host: '192.168.1.20:3000', ...headers } });

  test('a browser that describes the request is believed', () => {
    assert.equal(isCrossSiteWrite(post({ 'sec-fetch-site': 'same-origin', origin: 'https://folio.example' })), false);
    assert.equal(isCrossSiteWrite(post({ 'sec-fetch-site': 'none' })), false);
    assert.equal(isCrossSiteWrite(post({ 'sec-fetch-site': 'cross-site', origin: 'https://evil.example' })), true);
    assert.equal(isCrossSiteWrite(post({ 'sec-fetch-site': 'same-site', origin: 'http://192.168.1.20:8080' })), true, 'another port is another app');
  });

  test('on a plain-http home network address the Origin is compared with the host asked for', () => {
    assert.equal(isCrossSiteWrite(post({ origin: 'http://192.168.1.20:3000' })), false);
    assert.equal(isCrossSiteWrite(post({ origin: 'http://192.168.1.20:8080' })), true);
    assert.equal(isCrossSiteWrite(post({ origin: 'http://evil.example' })), true);
    assert.equal(isCrossSiteWrite(post({ origin: 'null' })), true);
    assert.equal(isCrossSiteWrite(post({ origin: 'not a url' })), true);
    assert.equal(isCrossSiteWrite(post({ host: 'FOLIO.lan:3000', origin: 'http://folio.lan:3000' })), false);
  });

  test('a reverse proxy can forward the public host, or the address can be listed', () => {
    assert.equal(isCrossSiteWrite(post({ host: 'folio:3000', origin: 'https://books.example' })), true);
    assert.equal(isCrossSiteWrite(post({ host: 'folio:3000', 'x-forwarded-host': 'books.example', origin: 'https://books.example' })), false);
    const allowed = parseAllowedOrigins(' https://books.example/ , nonsense, http://nas.lan:8080/path ');
    assert.deepEqual([...allowed], ['https://books.example', 'http://nas.lan:8080']);
    assert.equal(isCrossSiteWrite(post({ host: 'folio:3000', origin: 'https://books.example', 'sec-fetch-site': 'cross-site' }), allowed), false);
    assert.equal(isCrossSiteWrite(post({ host: 'folio:3000', origin: 'https://other.example', 'sec-fetch-site': 'cross-site' }), allowed), true);
  });

  test('rejects non-HTTP schemes, cross-scheme origins, and cross-origin Referers', () => {
    assert.equal(isCrossSiteWrite(post({ origin: 'ftp://192.168.1.20:3000' })), true);
    assert.equal(isCrossSiteWrite(post({ origin: 'http://192.168.1.20:3000', 'x-forwarded-proto': 'https' })), true);
    assert.equal(isCrossSiteWrite({ method: 'POST', protocol: 'https', headers: { host: 'books.example', origin: 'http://books.example' } }), true);
    assert.equal(isCrossSiteWrite(post({ referer: 'https://evil.example/attack' })), true);
    assert.equal(isCrossSiteWrite(post({ referer: 'http://192.168.1.20:3000/library' })), false);
    assert.equal(
      isCrossSiteWrite(
        { method: 'POST', protocol: 'http', host: 'folio:3000', headers: { host: 'folio:3000', 'x-forwarded-host': 'evil.example', origin: 'http://evil.example' } },
        new Set(),
        { trustProxy: true }
      ),
      true,
      'untrusted x-forwarded-host is ignored when trustProxy is active'
    );
  });

  test('buckets IPv6 lockout keys by /64 while keeping IPv4-mapped addresses distinct', () => {
    assert.equal(failureKey('2001:db8:abcd:0001::1'), failureKey('2001:db8:abcd:0001::beef'));
    assert.notEqual(failureKey('2001:db8:abcd:0001::1'), failureKey('2001:db8:abcd:0002::1'));
    assert.equal(failureKey('::ffff:10.8.8.1'), '10.8.8.1');
    assert.notEqual(failureKey('::ffff:10.8.8.1'), failureKey('::ffff:10.8.8.2'));
    assert.equal(failureKey('::1'), '::1');
  });

  test('scripts and reads are left alone', () => {
    assert.equal(isCrossSiteWrite(post({})), false, 'curl sends neither header');
    for (const method of ['GET', 'HEAD', 'OPTIONS']) {
      assert.equal(isCrossSiteWrite({ method, headers: { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' } }), false);
    }
    for (const method of ['PUT', 'PATCH', 'DELETE']) {
      assert.equal(isCrossSiteWrite({ method, headers: { host: 'a:1', origin: 'https://evil.example' } }), true);
    }
  });
});

describe('with no password set', () => {
  let app;
  before(async () => {
    app = await buildApp({ logLevel: 'silent', distDir, auth: { username: 'folio', password: '' } });
  });
  after(() => app.close());

  test('everything is open, as before', async () => {
    assert.equal(app.authEnabled, false);
    assert.equal((await app.inject({ method: 'GET', url: '/api/books' })).statusCode, 200);
    const page = await app.inject({ method: 'GET', url: '/' });
    assert.equal(page.statusCode, 200);
    assert.equal(page.headers['set-cookie'], undefined);
  });

  test('another website still cannot change the library', async () => {
    const payload = { name: 'Planted shelf' };
    const blocked = await app.inject({ method: 'POST', url: '/api/shelves', payload, headers: { host: '192.168.1.20:3000', origin: 'http://evil.example' } });
    assert.equal(blocked.statusCode, 403);
    assert.match(blocked.json().error, /came from another website/);

    const form = await app.inject({
      method: 'POST',
      url: '/api/shelves',
      payload: 'name=Planted',
      headers: { 'content-type': 'text/plain', 'sec-fetch-site': 'cross-site', origin: 'https://evil.example' }
    });
    assert.equal(form.statusCode, 403);
    assert.equal((await app.inject({ method: 'DELETE', url: '/api/books/bk-gatsby', headers: { 'sec-fetch-site': 'cross-site' } })).statusCode, 403);
    assert.equal((await app.inject({ method: 'GET', url: '/api/books' })).json().length, 8, 'nothing changed');

    const own = await app.inject({ method: 'POST', url: '/api/shelves', payload, headers: { host: '192.168.1.20:3000', origin: 'http://192.168.1.20:3000' } });
    assert.equal(own.statusCode, 200);
  });

  test('no CORS headers are offered to other origins', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/books', headers: { origin: 'https://evil.example' } });
    assert.equal(res.headers['access-control-allow-origin'], undefined);
    const preflight = await app.inject({
      method: 'OPTIONS',
      url: '/api/shelves',
      headers: { origin: 'https://evil.example', 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type' }
    });
    assert.equal(preflight.headers['access-control-allow-origin'], undefined);
  });
});

describe('with FOLIO_PASSWORD set', () => {
  let app;
  const good = { authorization: basic('folio', 'correct horse: battery ünïcode') };

  before(async () => {
    app = await buildApp({ logLevel: 'silent', distDir, auth: { username: 'folio', password: 'correct horse: battery ünïcode' } });
  });
  after(() => app.close());

  test('pages and the API ask for a sign-in', async () => {
    assert.equal(app.authEnabled, true);
    for (const url of ['/', '/library', '/api/books', '/api/settings', '/api/search/cover?url=https%3A%2F%2Fexample.org%2Fc.jpg', '/data/covers/x.jpg', '/api/books/bk-gatsby/preview', '/api/books/bk-gatsby/preview/0', '/api/books/bk-gatsby/download?inline=1', '/api/nope']) {
      const res = await app.inject({ method: 'GET', url });
      assert.equal(res.statusCode, 401, url);
      assert.equal(res.headers['www-authenticate'], 'Basic realm="folio", charset="UTF-8"');
      assert.deepEqual(res.json(), { error: 'Sign in to Folio.' });
    }
    assert.equal((await app.inject({ method: 'POST', url: '/api/shelves', payload: { name: 'X' } })).statusCode, 401);
    for (const url of ['/api/books/upload', '/api/books/bk-gatsby/file', '/api/books/bk-gatsby/cover']) {
      assert.equal((await app.inject({ method: 'POST', url, payload: 'x', headers: { 'content-type': 'multipart/form-data; boundary=x' } })).statusCode, 401, url);
    }
  });

  test('the health check and the home-screen files stay reachable without leaking library counts or bypassing lockout', async () => {
    const health = await app.inject({ method: 'GET', url: '/api/health' });
    assert.equal(health.statusCode, 200);
    assert.deepEqual(health.json(), { ok: true }, 'unauthenticated health omits library metadata');
    // Basic credentials are deliberately NOT evaluated on public /api/health so it cannot bypass lockout.
    const basicHealth = await app.inject({ method: 'GET', url: '/api/health', headers: good });
    assert.equal(basicHealth.statusCode, 200);
    assert.deepEqual(basicHealth.json(), { ok: true });
    // An already-signed session cookie still receives full counts.
    const cookie = cookieOf(await app.inject({ method: 'GET', url: '/', headers: good }));
    const sessionHealth = await app.inject({ method: 'GET', url: '/api/health', headers: { cookie } });
    assert.equal(sessionHealth.statusCode, 200);
    assert.equal(typeof sessionHealth.json().books, 'number');
    assert.equal((await app.inject({ method: 'GET', url: '/manifest.webmanifest' })).statusCode, 200);
    assert.equal((await app.inject({ method: 'GET', url: '/icon.svg' })).statusCode, 200);
    assert.equal((await app.inject({ method: 'GET', url: '/api/health?x=1' })).statusCode, 200);
    assert.equal((await app.inject({ method: 'GET', url: '/api/health/../books' })).statusCode, 401);
  });

  test('wrong name or password is refused', async () => {
    for (const authorization of [
      basic('folio', 'wrong'),
      basic('admin', 'correct horse: battery ünïcode'),
      basic('folio', ''),
      basic('', ''),
      'Basic !!!not-base64!!!',
      'Bearer something',
      `Basic ${Buffer.from('no-colon').toString('base64')}`
    ]) {
      const res = await app.inject({ method: 'GET', url: '/api/books', headers: { authorization }, remoteAddress: '10.0.0.5' });
      assert.equal(res.statusCode, 401, authorization);
      assert.equal(res.headers['set-cookie'], undefined);
    }
  });

  test('the right password works and starts a session', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/books', headers: good });
    assert.equal(res.statusCode, 200);
    assert.match(String(res.headers['set-cookie']), /^folio_session=\d+\.[0-9a-f]{64}; Path=\/; Max-Age=2592000; HttpOnly; SameSite=Lax$/);

    const viaProxy = await app.inject({ method: 'GET', url: '/', headers: { ...good, 'x-forwarded-proto': 'https' } });
    assert.match(String(viaProxy.headers['set-cookie']), /; SameSite=Lax; Secure$/);
  });

  test('the session cookie alone is enough afterwards', async () => {
    const cookie = cookieOf(await app.inject({ method: 'GET', url: '/', headers: good }));
    const res = await app.inject({ method: 'GET', url: '/api/books', headers: { cookie: `theme=dark; ${cookie}` } });
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers['set-cookie'], undefined, 'a session is not re-issued on every request');
    const write = await app.inject({ method: 'POST', url: '/api/shelves', payload: { name: 'Signed-in shelf' }, headers: { cookie } });
    assert.equal(write.statusCode, 200);
  });

  test('a forged, altered or expired cookie is not', async (t) => {
    const cookie = cookieOf(await app.inject({ method: 'GET', url: '/', headers: good }));
    const [expires, signature] = cookie.replace('folio_session=', '').split('.');
    const flipped = signature.replace(/.$/, (c) => (c === '0' ? '1' : '0'));
    for (const forged of [
      `folio_session=${Number(expires) + 1000}.${signature}`,
      `folio_session=${expires}.${flipped}`,
      `folio_session=${expires}.${signature.toUpperCase()}`,
      `folio_session=${expires}.`,
      `folio_session=.${signature}`,
      `folio_session=${expires}`,
      'folio_session=9999999999999.abc',
      'folio_session='
    ]) {
      assert.equal((await app.inject({ method: 'GET', url: '/api/books', headers: { cookie: forged } })).statusCode, 401, forged);
    }

    t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 31 * 24 * 60 * 60 * 1000 });
    assert.equal((await app.inject({ method: 'GET', url: '/api/books', headers: { cookie } })).statusCode, 401, 'expired after 30 days');
  });

  test('a write from another website is refused even with valid credentials', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/shelves',
      payload: { name: 'X' },
      headers: { ...good, 'sec-fetch-site': 'cross-site', origin: 'https://evil.example' }
    });
    assert.equal(res.statusCode, 403);
  });

  test('repeated wrong guesses lock that address out, and only that address', async () => {
    const ip = '10.9.9.9';
    const cookie = cookieOf(await app.inject({ method: 'GET', url: '/', headers: good, remoteAddress: ip }));
    for (let i = 0; i < 20; i++) {
      const res = await app.inject({ method: 'GET', url: '/api/books', headers: { authorization: basic('folio', `guess-${i}`) }, remoteAddress: ip });
      assert.equal(res.statusCode, 401);
    }
    const locked = await app.inject({ method: 'GET', url: '/api/books', headers: good, remoteAddress: ip });
    assert.equal(locked.statusCode, 429);
    assert.ok(Number(locked.headers['retry-after']) > 0 && Number(locked.headers['retry-after']) <= 600);

    assert.equal((await app.inject({ method: 'GET', url: '/api/books', headers: { cookie }, remoteAddress: ip })).statusCode, 200, 'someone already signed in carries on');
    assert.equal((await app.inject({ method: 'GET', url: '/api/books', headers: good, remoteAddress: '10.9.9.10' })).statusCode, 200);
    assert.equal((await app.inject({ method: 'GET', url: '/api/health', remoteAddress: ip })).statusCode, 200);
  });

  test('asking without credentials does not count as a wrong guess', async () => {
    const ip = '10.7.7.7';
    for (let i = 0; i < 30; i++) {
      assert.equal((await app.inject({ method: 'GET', url: '/', remoteAddress: ip })).statusCode, 401);
    }
    assert.equal((await app.inject({ method: 'GET', url: '/', headers: good, remoteAddress: ip })).statusCode, 200);
  });

  test('changing the password signs everyone out', async () => {
    const cookie = cookieOf(await app.inject({ method: 'GET', url: '/', headers: good }));
    const changed = await buildApp({ logLevel: 'silent', distDir, auth: { username: 'folio', password: 'a new password' } });
    try {
      assert.equal((await changed.inject({ method: 'GET', url: '/api/books', headers: { cookie } })).statusCode, 401);
      assert.equal((await changed.inject({ method: 'GET', url: '/api/books', headers: good })).statusCode, 401);
      assert.equal((await changed.inject({ method: 'GET', url: '/api/books', headers: { authorization: basic('folio', 'a new password') } })).statusCode, 200);
    } finally {
      await changed.close();
    }
  });

  test('the same password survives a restart with the session intact', async () => {
    const cookie = cookieOf(await app.inject({ method: 'GET', url: '/', headers: good }));
    const restarted = await buildApp({ logLevel: 'silent', distDir, auth: { username: 'folio', password: 'correct horse: battery ünïcode' } });
    try {
      assert.equal((await restarted.inject({ method: 'GET', url: '/api/books', headers: { cookie } })).statusCode, 200);
    } finally {
      await restarted.close();
    }
  });

  test('the settings API never exposes the session secret', async () => {
    const settings = (await app.inject({ method: 'GET', url: '/api/settings', headers: good })).json();
    assert.equal(Object.keys(settings).some((k) => k.startsWith('internal')), false);
    assert.equal(JSON.stringify(settings).match(/[0-9a-f]{64}/), null);
  });

  test('sends defense-in-depth CSP, framing, and cache-control headers', async () => {
    const res = await app.inject({ method: 'GET', url: '/', headers: good });
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers['x-frame-options'], 'DENY');
    const csp = String(res.headers['content-security-policy'] || '');
    assert.match(csp, /frame-ancestors 'none'/);
    assert.match(csp, /default-src 'self'/);
    assert.match(csp, /object-src 'none'/);
    assert.match(csp, /script-src 'self' 'wasm-unsafe-eval'/);

    const opds = await app.inject({ method: 'GET', url: '/opds', headers: good });
    assert.equal(opds.statusCode, 200);
    assert.equal(opds.headers['cache-control'], 'no-store');

    const crossSearch = await app.inject({
      method: 'GET',
      url: '/api/search?q=test',
      headers: { ...good, 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'no-cors' }
    });
    assert.equal(crossSearch.statusCode, 403);
    const crossHeadSearch = await app.inject({
      method: 'HEAD',
      url: '/api/search?q=test',
      headers: { ...good, 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'no-cors' }
    });
    assert.equal(crossHeadSearch.statusCode, 403);

    // Authenticated private covers are never stored in browser HTTP cache.
    const coverPath = path.join(dataDir, 'covers', 'auth-private.jpg');
    fs.writeFileSync(coverPath, Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(400, 1)]));
    try {
      const cov = await app.inject({ method: 'GET', url: '/data/covers/auth-private.jpg', headers: good });
      assert.equal(cov.statusCode, 200);
      assert.equal(cov.headers['cache-control'], 'private, no-store');
    } finally {
      fs.rmSync(coverPath, { force: true });
    }
  });

  test('IPv6 lockout groups addresses by /64 prefix', async () => {
    for (let i = 1; i <= 20; i++) {
      const res = await app.inject({
        method: 'GET',
        url: '/api/books',
        headers: { authorization: basic('folio', `bad-${i}`) },
        remoteAddress: `2001:db8:1111:2222::${i.toString(16)}`
      });
      assert.equal(res.statusCode, 401);
    }
    const locked = await app.inject({
      method: 'GET',
      url: '/api/books',
      headers: good,
      remoteAddress: '2001:db8:1111:2222::ffff'
    });
    assert.equal(locked.statusCode, 429);
    const otherSubnet = await app.inject({
      method: 'GET',
      url: '/api/books',
      headers: good,
      remoteAddress: '2001:db8:1111:3333::1'
    });
    assert.equal(otherSubnet.statusCode, 200);
  });

  test('session cookie Secure flag uses rightmost x-forwarded-proto when trustProxy is off', async () => {
    const downgraded = await app.inject({
      method: 'GET',
      url: '/',
      headers: { ...good, 'x-forwarded-proto': 'http, https' }
    });
    assert.match(String(downgraded.headers['set-cookie']), /; Secure$/);
    const spoofed = await app.inject({
      method: 'GET',
      url: '/',
      headers: { ...good, 'x-forwarded-proto': 'https, http' }
    });
    assert.doesNotMatch(String(spoofed.headers['set-cookie']), /; Secure$/);
  });

  test('without FOLIO_TRUST_PROXY nobody is believed about another address', async () => {
    const ip = '10.6.6.6';
    for (let i = 0; i < 20; i++) {
      const headers = { authorization: basic('folio', `guess-${i}`), 'x-forwarded-for': `203.0.113.${i}` };
      assert.equal((await app.inject({ method: 'GET', url: '/api/books', headers, remoteAddress: ip })).statusCode, 401);
    }
    const locked = await app.inject({ method: 'GET', url: '/api/books', headers: { ...good, 'x-forwarded-for': '203.0.113.99' }, remoteAddress: ip });
    assert.equal(locked.statusCode, 429, 'a new address in the header does not start a new count');
  });
});

describe('FOLIO_TRUST_PROXY', () => {
  test('is off unless it names addresses', () => {
    for (const off of [undefined, '', '   ', 'false', 'OFF', 'no']) assert.equal(parseTrustProxy(off), false, String(off));
    assert.deepEqual(parseTrustProxy('172.18.0.2'), ['172.18.0.2']);
    assert.deepEqual(parseTrustProxy(' 172.16.0.0/12 , Loopback,fd00::/8, ::1 ,'), ['172.16.0.0/12', 'loopback', 'fd00::/8', '::1']);
  });

  test('anything else stops the server with a sentence instead of being ignored', () => {
    // A count of proxies and "true" would both take a visitor's own word for an address.
    for (const bad of ['1', 'true', 'yes', 'nginx', 'proxy.lan', '10.0.0.0/33', '10.0.0.0/0', '10.0.0.0/8/8', '::1/129', '10.0.0.1 10.0.0.2', '10.0.0.1,,nonsense']) {
      assert.throws(() => parseTrustProxy(bad), (err) => err.code === 'FOLIO_CONFIG' && err.message.includes(`"${bad}"`), bad);
    }
  });

  describe('with the proxy named', () => {
    const proxy = '172.18.0.2';
    const good = { authorization: basic('folio', 'correct horse') };
    let app;
    before(async () => {
      app = await buildApp({ logLevel: 'silent', distDir, auth: { username: 'folio', password: 'correct horse' }, trustProxy: parseTrustProxy(`${proxy}, loopback`) });
    });
    after(() => app.close());

    const viaProxy = (visitor, headers) =>
      app.inject({ method: 'GET', url: '/api/books', headers: { ...headers, 'x-forwarded-for': visitor }, remoteAddress: proxy });

    test('wrong guesses lock out the visitor who made them, not everyone behind the proxy', async () => {
      for (let i = 0; i < 20; i++) {
        assert.equal((await viaProxy('203.0.113.7', { authorization: basic('folio', `guess-${i}`) })).statusCode, 401);
      }
      assert.equal((await viaProxy('203.0.113.7', good)).statusCode, 429);
      assert.equal((await viaProxy('203.0.113.8', good)).statusCode, 200, 'another visitor through the same proxy signs in');
      assert.equal((await app.inject({ method: 'GET', url: '/api/books', headers: good, remoteAddress: proxy })).statusCode, 200, 'and so does the proxy machine itself');
    });

    test('a visitor cannot pass for someone else by writing the header', async () => {
      // The proxy adds the address it saw to whatever the visitor sent; only that last one counts.
      for (let i = 0; i < 20; i++) {
        const res = await viaProxy(`198.51.100.${i}, 203.0.113.50`, { authorization: basic('folio', `guess-${i}`) });
        assert.equal(res.statusCode, 401);
      }
      assert.equal((await viaProxy('198.51.100.200, 203.0.113.50', good)).statusCode, 429);
      assert.equal((await viaProxy('198.51.100.3', good)).statusCode, 200, 'the addresses it made up are not locked out');
    });

    test('a machine that is not the proxy is not believed', async () => {
      const direct = '192.168.1.77';
      for (let i = 0; i < 20; i++) {
        const headers = { authorization: basic('folio', `guess-${i}`), 'x-forwarded-for': `203.0.113.${100 + i}` };
        assert.equal((await app.inject({ method: 'GET', url: '/api/books', headers, remoteAddress: direct })).statusCode, 401);
      }
      const locked = await app.inject({ method: 'GET', url: '/api/books', headers: { ...good, 'x-forwarded-for': '203.0.113.200' }, remoteAddress: direct });
      assert.equal(locked.statusCode, 429);
    });
  });
});
