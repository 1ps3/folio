// Book Clubs Hub backend, OIDC JWT verification, security invariants, SSE live
// events, and FOLIO_MODE=clubs route gating. Uses ephemeral local RSA/EC keys
// and a local mock JWKS HTTP server: zero internet access, zero touches to data/.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { mockUpstream, removeDir, useTempDataDir, waitFor } from './helpers.mjs';

for (const key of [
  'FOLIO_MODE',
  'FOLIO_CLUBS_ENABLED',
  'FOLIO_CLUBS_LOCAL_AUTH',
  'FOLIO_CLUB_SECRET',
  'FOLIO_APPLE_CLIENT_ID',
  'APPLE_CLIENT_ID',
  'FOLIO_GOOGLE_CLIENT_ID',
  'GOOGLE_CLIENT_ID',
  'FOLIO_TRUST_PROXY'
]) {
  delete process.env[key];
}

function totalVotes(poll) {
  return poll.options.reduce((sum, option) => sum + option.vote_count, 0);
}

const dataDir = useTempDataDir();
const distDir = path.join(dataDir, 'dist');
fs.mkdirSync(distDir, { recursive: true });
fs.writeFileSync(path.join(distDir, 'index.html'), '<!doctype html><title>folio clubs test</title>');

const { buildApp } = await import('../server/app.mjs');
const { db, closeDb } = await import('../server/db.mjs');
const { parseAllowedOrigins } = await import('../server/auth.mjs');

after(() => {
  closeDb();
  removeDir(dataDir);
});

// ── Crypto, JWT & HTTP test helpers ──

function b64url(input) {
  if (Buffer.isBuffer(input)) return input.toString('base64url');
  const text = typeof input === 'string' ? input : JSON.stringify(input);
  return Buffer.from(text, 'utf8').toString('base64url');
}

function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function makeRsaKey(kid) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid, use: 'sig', alg: 'RS256' };
  const pem = publicKey.export({ type: 'spki', format: 'pem' });
  return { kid, publicKey, privateKey, jwk, pem };
}

function makeEcKey(kid) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid, use: 'sig', alg: 'ES256' };
  const pem = publicKey.export({ type: 'spki', format: 'pem' });
  return { kid, publicKey, privateKey, jwk, pem };
}

function signJwt({ header, payload, privateKey, alg = 'RS256' }) {
  const encodedHeader = b64url(header);
  const encodedPayload = b64url(payload);
  const signingInput = `${encodedHeader}.${encodedPayload}`;
  let sig = '';
  if (alg === 'RS256') {
    sig = crypto.sign('sha256', Buffer.from(signingInput), privateKey).toString('base64url');
  } else if (alg === 'ES256') {
    sig = crypto
      .sign('sha256', Buffer.from(signingInput), { key: privateKey, dsaEncoding: 'ieee-p1363' })
      .toString('base64url');
  } else if (alg === 'HS256') {
    sig = crypto.createHmac('sha256', privateKey).update(signingInput).digest('base64url');
  } else if (alg === 'none') {
    sig = '';
  } else {
    throw new Error(`Unsupported test alg: ${alg}`);
  }
  return `${signingInput}.${sig}`;
}

/** Flips a character in the middle of a base64url segment so decoded bytes always change. */
function tamperB64url(segment) {
  const idx = Math.floor(segment.length / 2);
  const replacement = segment[idx] === 'A' ? 'B' : 'A';
  return `${segment.slice(0, idx)}${replacement}${segment.slice(idx + 1)}`;
}

function setCookiesOf(res) {
  const raw = res.headers['set-cookie'];
  if (!raw) return [];
  return Array.isArray(raw) ? raw.map(String) : [String(raw)];
}

function findSetCookie(res, name = 'folio_club_session') {
  return setCookiesOf(res).find((entry) => entry.startsWith(`${name}=`)) || '';
}

function cookiePairOf(res, name = 'folio_club_session') {
  return findSetCookie(res, name).split(';')[0];
}

const bearer = (token) => ({ authorization: `Bearer ${token}` });

const nowSec = () => Math.floor(Date.now() / 1000);

async function createLocalUser(app, displayName, avatarColor, extra = {}) {
  const payload = { display_name: displayName };
  if (avatarColor !== undefined) payload.avatar_color = avatarColor;
  const res = await app.inject({
    method: 'POST',
    url: '/api/clubs/auth/local',
    payload,
    ...extra
  });
  assert.equal(res.statusCode, 200, `local signup for ${displayName} failed: ${res.body}`);
  const body = res.json();
  return {
    profile: body.profile,
    token: body.token,
    cookie: cookiePairOf(res),
    headers: bearer(body.token)
  };
}

function openSseClient(baseUrl, clubId, token) {
  return new Promise((resolve, reject) => {
    const url = new URL(`/api/clubs/${clubId}/events`, baseUrl);
    const events = [];
    let buffer = '';
    let settled = false;

    const req = http.get(
      url,
      {
        agent: false,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'text/event-stream'
        }
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          if (!settled) {
            settled = true;
            reject(new Error(`SSE connection failed with HTTP ${res.statusCode}`));
          }
          return;
        }
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          buffer += chunk.replace(/\r\n/g, '\n');
          let boundary;
          while ((boundary = buffer.indexOf('\n\n')) !== -1) {
            const block = buffer.slice(0, boundary);
            buffer = buffer.slice(boundary + 2);
            if (!block.trim()) continue;
            let eventName = 'message';
            const dataLines = [];
            for (const line of block.split('\n')) {
              if (!line || line.startsWith(':')) continue;
              if (line.startsWith('event:')) eventName = line.slice(6).trim();
              else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
            }
            if (dataLines.length > 0) {
              const rawData = dataLines.join('\n');
              let data = rawData;
              try {
                data = JSON.parse(rawData);
              } catch {
                // Keep raw string when payload is not JSON.
              }
              events.push({ event: eventName, data });
            }
          }
        });
        res.on('error', () => {});
        if (!settled) {
          settled = true;
          resolve({
            statusCode: res.statusCode,
            headers: res.headers,
            events,
            close: () => {
              req.destroy();
              res.destroy();
            }
          });
        }
      }
    );
    req.on('error', (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
  });
}

// ── 1. Apple OIDC JWT verification ──

describe('Apple OIDC JWT verification', () => {
  const appleRsa1 = makeRsaKey('apple-rsa-1');
  const appleRsa2 = makeRsaKey('apple-rsa-2');
  const appleEc1 = makeEcKey('apple-ec-1');
  const rogueRsa = makeRsaKey('apple-rsa-1'); // Same kid, different private key

  let appleKeys = [appleRsa1.jwk, appleEc1.jwk];
  let jwks;
  let app;

  const appleToken = (claimOverrides = {}, { key = appleRsa1, headerOverrides = {}, alg = 'RS256' } = {}) => {
    const now = nowSec();
    const header = { alg, typ: 'JWT', kid: key.kid, ...headerOverrides };
    const payload = {
      iss: 'https://appleid.apple.com',
      aud: 'com.folio.ios',
      sub: '001234.apple-user-sub.5678',
      email: 'alice@privaterelay.appleid.com',
      email_verified: 'true',
      iat: now,
      exp: now + 600,
      ...claimOverrides
    };
    return signJwt({ header, payload, privateKey: key.privateKey, alg });
  };

  before(async () => {
    jwks = await mockUpstream((_req, res, url) => {
      if (url.pathname === '/apple/keys') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ keys: appleKeys }));
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });

    app = await buildApp({
      logLevel: 'silent',
      distDir,
      auth: { username: 'folio', password: '' },
      clubsAuth: {
        appleClientIds: 'com.folio.ios, com.folio.web',
        googleClientIds: '',
        clubSecret: 'apple-oidc-test-secret-material-0123456789',
        appleJwksUrl: `${jwks.origin}/apple/keys`,
        allowPrivateJwks: true,
        jwksTtlMs: 60_000,
        jwksRefreshCooldownMs: 15,
        rateLimits: { auth: { max: 200, windowMs: 60_000 }, join: { max: 200, windowMs: 60_000 } }
      }
    });
  });

  after(async () => {
    await app.close();
    await jwks.close();
  });

  test('reports configured auth providers and returns 503 for unconfigured providers', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/clubs/auth/providers' });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { local: true, apple: true, google: false });

    const unconfiguredGoogle = await app.inject({
      method: 'POST',
      url: '/api/clubs/auth/google',
      payload: { id_token: 'a.b.c' }
    });
    assert.equal(unconfiguredGoogle.statusCode, 503);

    const localOnlyApp = await buildApp({
      logLevel: 'silent',
      distDir,
      auth: { username: 'folio', password: '' },
      clubsAuth: { appleClientIds: '', googleClientIds: '' }
    });
    try {
      const providers = await localOnlyApp.inject({ method: 'GET', url: '/api/clubs/auth/providers' });
      assert.equal(providers.statusCode, 200);
      assert.deepEqual(providers.json(), { local: true, apple: false, google: false });
      const noApple = await localOnlyApp.inject({
        method: 'POST',
        url: '/api/clubs/auth/apple',
        payload: { id_token: 'a.b.c' }
      });
      assert.equal(noApple.statusCode, 503);
    } finally {
      await localOnlyApp.close();
    }
  });

  test('valid RS256 Apple ID token creates profile, sets HttpOnly cookie, hides provider_sub, and re-login is idempotent', async () => {
    const sub = '001234.apple-primary.9999';
    const first = await app.inject({
      method: 'POST',
      url: '/api/clubs/auth/apple',
      payload: { id_token: appleToken({ sub }), display_name: 'Alice Apple' }
    });
    assert.equal(first.statusCode, 200);
    const body = first.json();
    assert.equal(body.profile.provider, 'apple');
    assert.equal(body.profile.display_name, 'Alice Apple');
    assert.equal(body.profile.email, 'alice@privaterelay.appleid.com');
    assert.ok(body.profile.id);
    assert.match(body.profile.avatar_color, /^#[0-9a-f]{6}$/i);
    assert.ok(body.profile.created_at);
    assert.ok(body.profile.updated_at);
    assert.equal('provider_sub' in body.profile, false, 'provider_sub must never be leaked');
    assert.equal(first.body.includes(sub), false, 'raw provider sub must never appear in response body');

    assert.match(body.token, /^fc1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    const setCookie = findSetCookie(first);
    assert.ok(setCookie.startsWith(`folio_club_session=${body.token};`));
    assert.match(setCookie, /;\s*HttpOnly/i);
    assert.match(setCookie, /;\s*SameSite=Lax/i);
    assert.doesNotMatch(setCookie, /;\s*Secure/i);

    const httpsRes = await app.inject({
      method: 'POST',
      url: '/api/clubs/auth/apple',
      payload: { id_token: appleToken({ sub, auth_time: nowSec() + 1 }), display_name: 'Ignored Rename' },
      headers: { 'x-forwarded-proto': 'https' }
    });
    assert.equal(httpsRes.statusCode, 200);
    assert.equal(httpsRes.json().profile.id, body.profile.id, 'idempotent re-login maps to same profile.id');
    assert.equal(httpsRes.json().profile.display_name, 'Alice Apple', 'existing custom display_name is preserved');
    assert.match(findSetCookie(httpsRes), /;\s*Secure/i);

    const profileRes = await app.inject({ method: 'GET', url: '/api/clubs/profile', headers: bearer(body.token) });
    assert.equal(profileRes.statusCode, 200);
    assert.equal(profileRes.json().id, body.profile.id);
    assert.equal('provider_sub' in profileRes.json(), false);
    assert.equal(profileRes.body.includes(sub), false);
  });

  test('supports multi-audience client IDs (Bundle ID + Web Services ID) and ES256 tokens', async () => {
    const webRes = await app.inject({
      method: 'POST',
      url: '/api/clubs/auth/apple',
      payload: { id_token: appleToken({ aud: 'com.folio.web', sub: 'apple-multi-aud-1' }) }
    });
    assert.equal(webRes.statusCode, 200);

    const arrWithAzp = await app.inject({
      method: 'POST',
      url: '/api/clubs/auth/apple',
      payload: {
        id_token: appleToken({
          aud: ['com.folio.web', 'com.other.service'],
          azp: 'com.folio.web',
          sub: 'apple-multi-aud-2'
        })
      }
    });
    assert.equal(arrWithAzp.statusCode, 200);

    const arrWithoutAzp = await app.inject({
      method: 'POST',
      url: '/api/clubs/auth/apple',
      payload: {
        id_token: appleToken({
          aud: ['com.folio.web', 'com.other.service'],
          sub: 'apple-multi-aud-3'
        })
      }
    });
    assert.equal(arrWithoutAzp.statusCode, 401);

    const es256Res = await app.inject({
      method: 'POST',
      url: '/api/clubs/auth/apple',
      payload: {
        id_token: appleToken({ sub: 'apple-es256-user' }, { key: appleEc1, alg: 'ES256' }),
        display_name: 'EC Reader'
      }
    });
    assert.equal(es256Res.statusCode, 200);
    assert.equal(es256Res.json().profile.display_name, 'EC Reader');
  });

  test('verifies Apple SHA-256 nonce preimage and rejects raw echo, omission, and mismatches', async () => {
    const rawNonce = 'folio-ios-nonce-9f8e7d6c';
    const hashedOk = await app.inject({
      method: 'POST',
      url: '/api/clubs/auth/apple',
      payload: {
        id_token: appleToken({ sub: 'apple-nonce-user', nonce: sha256Hex(rawNonce) }),
        nonce: rawNonce
      }
    });
    assert.equal(hashedOk.statusCode, 200);

    // Raw echo (copying payload.nonce into body.nonce) must be rejected (S3)
    const rawEchoRejected = await app.inject({
      method: 'POST',
      url: '/api/clubs/auth/apple',
      payload: {
        id_token: appleToken({ sub: 'apple-nonce-user', nonce: rawNonce }),
        nonce: rawNonce
      }
    });
    assert.equal(rawEchoRejected.statusCode, 401);

    // Omitting body.nonce when JWT carries payload.nonce must be rejected (S3)
    const omittedRejected = await app.inject({
      method: 'POST',
      url: '/api/clubs/auth/apple',
      payload: {
        id_token: appleToken({ sub: 'apple-nonce-user', nonce: sha256Hex('omitted-nonce-check') })
      }
    });
    assert.equal(omittedRejected.statusCode, 401);

    const mismatch = await app.inject({
      method: 'POST',
      url: '/api/clubs/auth/apple',
      payload: {
        id_token: appleToken({ sub: 'apple-nonce-user', nonce: sha256Hex(rawNonce) }),
        nonce: 'wrong-nonce'
      }
    });
    assert.equal(mismatch.statusCode, 401);

    const missingClaim = await app.inject({
      method: 'POST',
      url: '/api/clubs/auth/apple',
      payload: {
        id_token: appleToken({ sub: 'apple-nonce-user' }),
        nonce: rawNonce
      }
    });
    assert.equal(missingClaim.statusCode, 401);
  });

  test('refreshes JWKS on key rotation when a new kid appears', async () => {
    const hitsBefore = jwks.requests.filter((r) => r.path === '/apple/keys').length;
    await new Promise((resolve) => setTimeout(resolve, 30));
    appleKeys = [appleRsa1.jwk, appleRsa2.jwk, appleEc1.jwk];

    const rotatedRes = await app.inject({
      method: 'POST',
      url: '/api/clubs/auth/apple',
      payload: {
        id_token: appleToken({ sub: 'apple-rotated-user' }, { key: appleRsa2 }),
        display_name: 'Rotated Key Reader'
      }
    });
    assert.equal(rotatedRes.statusCode, 200);
    assert.equal(rotatedRes.json().profile.display_name, 'Rotated Key Reader');
    const hitsAfter = jwks.requests.filter((r) => r.path === '/apple/keys').length;
    assert.ok(hitsAfter > hitsBefore, 'backend fetched fresh JWKS upon encountering unknown kid');
  });

  test('rejects expired, future-nbf, wrong-iss/aud, alg:none, HS256 key-confusion, tampered, unknown-kid, and malformed Apple tokens', async () => {
    const now = nowSec();
    const valid = appleToken({ sub: 'apple-tamper-target' });
    const [h, p, s] = valid.split('.');
    const tamperedSig = `${h}.${p}.${tamperB64url(s)}`;
    const tamperedPayload = `${h}.${b64url({
      iss: 'https://appleid.apple.com',
      aud: 'com.folio.ios',
      sub: 'hijacked-sub',
      iat: now,
      exp: now + 600
    })}.${s}`;

    const algNoneEmpty = signJwt({
      header: { alg: 'none', typ: 'JWT', kid: appleRsa1.kid },
      payload: { iss: 'https://appleid.apple.com', aud: 'com.folio.ios', sub: 'evil', iat: now, exp: now + 600 },
      alg: 'none'
    });
    const algNoneFakeSig = `${algNoneEmpty}fakesig`;

    const hs256PemConfusion = signJwt({
      header: { alg: 'HS256', typ: 'JWT', kid: appleRsa1.kid },
      payload: { iss: 'https://appleid.apple.com', aud: 'com.folio.ios', sub: 'evil-pem', iat: now, exp: now + 600 },
      privateKey: appleRsa1.pem,
      alg: 'HS256'
    });
    const hs256JwkConfusion = signJwt({
      header: { alg: 'HS256', typ: 'JWT', kid: appleRsa1.kid },
      payload: { iss: 'https://appleid.apple.com', aud: 'com.folio.ios', sub: 'evil-jwk', iat: now, exp: now + 600 },
      privateKey: JSON.stringify(appleRsa1.jwk),
      alg: 'HS256'
    });

    const cases = [
      ['expired exp', appleToken({ exp: now - 120, iat: now - 720 })],
      ['future nbf', appleToken({ nbf: now + 120 })],
      ['far-future iat', appleToken({ iat: now + 600 })],
      ['wrong iss', appleToken({ iss: 'https://evil.example' })],
      ['trailing-slash iss', appleToken({ iss: 'https://appleid.apple.com/' })],
      ['wrong aud', appleToken({ aud: 'com.evil.client' })],
      ['empty sub', appleToken({ sub: '' })],
      ['alg none empty sig', algNoneEmpty],
      ['alg none fake sig', algNoneFakeSig],
      ['HS256 PEM key confusion', hs256PemConfusion],
      ['HS256 JWK key confusion', hs256JwkConfusion],
      ['tampered signature', tamperedSig],
      ['tampered payload', tamperedPayload],
      ['wrong signing key with valid kid', appleToken({ sub: 'rogue' }, { key: rogueRsa })],
      ['unknown kid', appleToken({ sub: 'unknown' }, { headerOverrides: { kid: 'non-existent-kid' } })],
      ['missing kid', appleToken({ sub: 'nokid' }, { headerOverrides: { kid: '' } })],
      ['malformed single segment', 'not-a-jwt'],
      ['malformed two segments', 'abc.def'],
      ['malformed four segments', 'a.b.c.d'],
      ['malformed json header', `${b64url('{not-json')}.${p}.${s}`],
      ['empty token', ''],
      ['oversized token (>16KB)', `${h}.${b64url({ iss: 'https://appleid.apple.com', pad: 'x'.repeat(17_000) })}.${s}`]
    ];

    for (const [label, idToken] of cases) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/clubs/auth/apple',
        payload: { id_token: idToken }
      });
      assert.ok(res.statusCode === 401 || (label === 'empty token' && res.statusCode === 400), `${label}: got ${res.statusCode}`);
      if (label !== 'empty token') {
        assert.equal(res.statusCode, 401, `${label}: expected 401, got ${res.statusCode} (${res.body})`);
      }
      assert.equal(findSetCookie(res), '', `${label}: must not set session cookie`);
    }
  });
});

// ── 2. Google OIDC JWT verification ──

describe('Google OIDC JWT verification', () => {
  const googleRsa = makeRsaKey('google-rsa-1');
  let jwks;
  let app;

  const googleToken = (claimOverrides = {}, { headerOverrides = {}, alg = 'RS256', privateKey = googleRsa.privateKey } = {}) => {
    const now = nowSec();
    const header = { alg, typ: 'JWT', kid: googleRsa.kid, ...headerOverrides };
    const payload = {
      iss: 'https://accounts.google.com',
      aud: 'google-ios-client.apps.googleusercontent.com',
      sub: 'google-sub-1001',
      email: 'grace@example.com',
      email_verified: true,
      name: 'Grace Hopper',
      iat: now,
      exp: now + 600,
      ...claimOverrides
    };
    return signJwt({ header, payload, privateKey, alg });
  };

  before(async () => {
    jwks = await mockUpstream((_req, res, url) => {
      if (url.pathname === '/google/certs') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ keys: [googleRsa.jwk] }));
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });

    app = await buildApp({
      logLevel: 'silent',
      distDir,
      auth: { username: 'folio', password: '' },
      clubsAuth: {
        appleClientIds: '',
        googleClientIds: 'google-ios-client.apps.googleusercontent.com, google-web-client.apps.googleusercontent.com',
        clubSecret: 'google-oidc-test-secret-material-0123456789',
        googleJwksUrl: `${jwks.origin}/google/certs`,
        allowPrivateJwks: true,
        jwksTtlMs: 60_000,
        jwksRefreshCooldownMs: 15,
        rateLimits: { auth: { max: 200, windowMs: 60_000 }, join: { max: 200, windowMs: 60_000 } }
      }
    });
  });

  after(async () => {
    await app.close();
    await jwks.close();
  });

  test('valid Google ID token with both valid issuers creates profile & session without leaking provider_sub', async () => {
    const first = await app.inject({
      method: 'POST',
      url: '/api/clubs/auth/google',
      payload: { id_token: googleToken({ sub: 'google-sub-primary' }) }
    });
    assert.equal(first.statusCode, 200);
    const body = first.json();
    assert.equal(body.profile.provider, 'google');
    assert.equal(body.profile.display_name, 'Grace Hopper');
    assert.equal(body.profile.email, 'grace@example.com');
    assert.equal('provider_sub' in body.profile, false);
    assert.equal(first.body.includes('google-sub-primary'), false);
    assert.ok(findSetCookie(first).includes(`folio_club_session=${body.token}`));

    const secondIss = await app.inject({
      method: 'POST',
      url: '/api/clubs/auth/google',
      payload: {
        id_token: googleToken({
          iss: 'accounts.google.com',
          aud: 'google-web-client.apps.googleusercontent.com',
          sub: 'google-sub-primary'
        })
      }
    });
    assert.equal(secondIss.statusCode, 200);
    assert.equal(secondIss.json().profile.id, body.profile.id);

    const rawNonce = 'google-nonce-xyz';
    const nonceOk = await app.inject({
      method: 'POST',
      url: '/api/clubs/auth/google',
      payload: { id_token: googleToken({ sub: 'google-sub-primary', nonce: sha256Hex(rawNonce) }), nonce: rawNonce }
    });
    assert.equal(nonceOk.statusCode, 200);

    const rawEchoBad = await app.inject({
      method: 'POST',
      url: '/api/clubs/auth/google',
      payload: { id_token: googleToken({ sub: 'google-sub-primary', nonce: rawNonce }), nonce: rawNonce }
    });
    assert.equal(rawEchoBad.statusCode, 401);

    const nonceBad = await app.inject({
      method: 'POST',
      url: '/api/clubs/auth/google',
      payload: { id_token: googleToken({ sub: 'google-sub-primary', nonce: sha256Hex(rawNonce) }), nonce: 'other' }
    });
    assert.equal(nonceBad.statusCode, 401);
  });

  test('rejects unverified email, string email_verified, wrong iss/aud, expired, tampered, alg:none, and HS256 Google tokens', async () => {
    const now = nowSec();
    const valid = googleToken();
    const [h, p, s] = valid.split('.');
    const cases = [
      ['email_verified false', googleToken({ email_verified: false })],
      ['email_verified string "true"', googleToken({ email_verified: 'true' })],
      ['email_verified missing', googleToken({ email_verified: undefined })],
      ['wrong iss', googleToken({ iss: 'https://appleid.apple.com' })],
      ['trailing-slash iss', googleToken({ iss: 'https://accounts.google.com/' })],
      ['wrong aud', googleToken({ aud: 'other-client.apps.googleusercontent.com' })],
      ['expired exp', googleToken({ exp: now - 120, iat: now - 720 })],
      ['future nbf', googleToken({ nbf: now + 120 })],
      ['tampered signature', `${h}.${p}.${tamperB64url(s)}`],
      ['alg none', googleToken({}, { alg: 'none' })],
      ['HS256 key confusion', googleToken({}, { alg: 'HS256', privateKey: googleRsa.pem })]
    ];

    for (const [label, idToken] of cases) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/clubs/auth/google',
        payload: { id_token: idToken }
      });
      assert.equal(res.statusCode, 401, `${label}: expected 401, got ${res.statusCode} (${res.body})`);
      assert.equal(findSetCookie(res), '', `${label}: must not set cookie`);
    }
  });
});

// ── 3. Signed club session tokens, profile, logout, CSRF & CORS ──

describe('Signed club session tokens, profile, logout, CSRF & CORS', () => {
  const allowedOrigin = 'https://clubs.folio.example';
  let app;

  before(async () => {
    app = await buildApp({
      logLevel: 'silent',
      distDir,
      mode: 'clubs',
      auth: { username: 'folio', password: '' },
      allowedOrigins: parseAllowedOrigins(allowedOrigin),
      clubsAuth: {
        clubSecret: 'session-and-cors-test-secret-0123456789',
        rateLimits: { auth: { max: 100, windowMs: 60_000 }, join: { max: 100, windowMs: 60_000 } }
      }
    });
  });

  after(() => app.close());

  test('authenticates with both Bearer token and session cookie, and rejects Basic or missing auth', async () => {
    const user = await createLocalUser(app, 'Nora Session', '#3b7a57');

    const viaBearer = await app.inject({ method: 'GET', url: '/api/clubs/profile', headers: bearer(user.token) });
    assert.equal(viaBearer.statusCode, 200);
    assert.equal(viaBearer.json().id, user.profile.id);
    assert.equal('provider_sub' in viaBearer.json(), false);

    const viaLowerBearer = await app.inject({
      method: 'GET',
      url: '/api/clubs/profile',
      headers: { authorization: `bearer ${user.token}` }
    });
    assert.equal(viaLowerBearer.statusCode, 200);

    const viaCookie = await app.inject({
      method: 'GET',
      url: '/api/clubs/profile',
      headers: { cookie: `theme=dark; ${user.cookie}` }
    });
    assert.equal(viaCookie.statusCode, 200);
    assert.equal(viaCookie.json().id, user.profile.id);

    const noAuth = await app.inject({ method: 'GET', url: '/api/clubs/profile' });
    assert.equal(noAuth.statusCode, 401);

    const basicAuth = await app.inject({
      method: 'GET',
      url: '/api/clubs/profile',
      headers: { authorization: `Basic ${Buffer.from('folio:secret').toString('base64')}` }
    });
    assert.equal(basicAuth.statusCode, 401);
  });

  test('rejects forged, tampered, wrong-secret, and expired session tokens', async (t) => {
    const user = await createLocalUser(app, 'Token Integrity');
    const [prefix, payloadB64, sigB64] = user.token.split('.');
    assert.equal(prefix, 'fc1');

    const tamperedPayload = b64url({ pid: 'prof-forged', iat: nowSec(), exp: nowSec() + 99999 });
    const wrongSecretSig = crypto
      .createHmac('sha256', 'wrong-secret')
      .update(`${prefix}.${payloadB64}`)
      .digest('base64url');

    const badTokens = [
      `${prefix}.${payloadB64}.${tamperB64url(sigB64)}`,
      `${prefix}.${tamperedPayload}.${sigB64}`,
      `fc2.${payloadB64}.${sigB64}`,
      `${prefix}.${payloadB64}.${wrongSecretSig}`,
      `${prefix}.${payloadB64}`,
      `${prefix}.${payloadB64}.${sigB64}.extra`,
      'not-a-token',
      ''
    ];

    for (const token of badTokens) {
      const viaBearer = await app.inject({ method: 'GET', url: '/api/clubs/profile', headers: bearer(token) });
      assert.equal(viaBearer.statusCode, 401, `Bearer rejected: ${token}`);
      const viaCookie = await app.inject({
        method: 'GET',
        url: '/api/clubs/profile',
        headers: { cookie: `folio_club_session=${token}` }
      });
      assert.equal(viaCookie.statusCode, 401, `Cookie rejected: ${token}`);
    }

    t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 31 * 24 * 60 * 60 * 1000 });
    try {
      const expiredBearer = await app.inject({ method: 'GET', url: '/api/clubs/profile', headers: bearer(user.token) });
      assert.equal(expiredBearer.statusCode, 401, 'expired bearer token rejected');
      const expiredCookie = await app.inject({
        method: 'GET',
        url: '/api/clubs/profile',
        headers: { cookie: user.cookie }
      });
      assert.equal(expiredCookie.statusCode, 401, 'expired session cookie rejected');
    } finally {
      t.mock.timers.reset();
    }
  });

  test('GET/PUT /api/clubs/profile validates inputs and updates cleanly; logout clears cookie', async () => {
    const user = await createLocalUser(app, 'Initial Name', '#112233');

    const updated = await app.inject({
      method: 'PUT',
      url: '/api/clubs/profile',
      headers: user.headers,
      payload: { display_name: 'Updated Name', avatar_color: '#abcdef' }
    });
    assert.equal(updated.statusCode, 200);
    assert.equal(updated.json().display_name, 'Updated Name');
    assert.equal(updated.json().avatar_color, '#abcdef');
    assert.equal('provider_sub' in updated.json(), false);

    const fetched = await app.inject({ method: 'GET', url: '/api/clubs/profile', headers: user.headers });
    assert.equal(fetched.statusCode, 200);
    assert.equal(fetched.json().display_name, 'Updated Name');
    assert.equal(fetched.json().avatar_color, '#abcdef');

    for (const badPayload of [
      { display_name: '' },
      { display_name: '    ' },
      { avatar_color: 'red' },
      { avatar_color: '#fff' },
      { avatar_color: '#zzzzzz' }
    ]) {
      const bad = await app.inject({
        method: 'PUT',
        url: '/api/clubs/profile',
        headers: user.headers,
        payload: badPayload
      });
      assert.equal(bad.statusCode, 400, JSON.stringify(badPayload));
    }

    const logout = await app.inject({
      method: 'POST',
      url: '/api/clubs/auth/logout',
      headers: { cookie: user.cookie }
    });
    assert.equal(logout.statusCode, 200);
    assert.deepEqual(logout.json(), { ok: true });
    const cleared = findSetCookie(logout);
    assert.match(cleared, /^folio_club_session=;/);
    assert.match(cleared, /Max-Age=0|Expires=Thu, 01 Jan 1970/i);
  });

  test('CSRF blocks cross-site cookie writes while allowing native Bearer clients and configured origins', async () => {
    const user = await createLocalUser(app, 'CSRF Tester');

    const blockedCrossSite = await app.inject({
      method: 'POST',
      url: '/api/clubs',
      payload: { name: 'Evil CSRF Club' },
      headers: {
        cookie: user.cookie,
        'sec-fetch-site': 'cross-site',
        origin: 'https://evil.example'
      }
    });
    assert.equal(blockedCrossSite.statusCode, 403);

    const nativeBearer = await app.inject({
      method: 'POST',
      url: '/api/clubs',
      payload: { name: 'Native App Club' },
      headers: user.headers
    });
    assert.equal(nativeBearer.statusCode, 201);
    assert.equal(nativeBearer.json().name, 'Native App Club');

    const allowedWeb = await app.inject({
      method: 'POST',
      url: '/api/clubs',
      payload: { name: 'Allowed Origin Club' },
      headers: {
        cookie: user.cookie,
        'sec-fetch-site': 'cross-site',
        origin: allowedOrigin
      }
    });
    assert.equal(allowedWeb.statusCode, 201);
  });

  test('CORS headers are emitted ONLY for configured FOLIO_ALLOWED_ORIGINS, never for unknown origins', async () => {
    const allowedGet = await app.inject({
      method: 'GET',
      url: '/api/clubs/auth/providers',
      headers: { origin: allowedOrigin }
    });
    assert.equal(allowedGet.statusCode, 200);
    assert.equal(allowedGet.headers['access-control-allow-origin'], allowedOrigin);
    assert.equal(allowedGet.headers['access-control-allow-credentials'], 'true');
    assert.match(String(allowedGet.headers.vary || ''), /Origin/i);

    const allowedPreflight = await app.inject({
      method: 'OPTIONS',
      url: '/api/clubs/join',
      headers: {
        origin: allowedOrigin,
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'content-type, authorization'
      }
    });
    assert.equal(allowedPreflight.statusCode, 204);
    assert.equal(allowedPreflight.headers['access-control-allow-origin'], allowedOrigin);
    assert.equal(allowedPreflight.headers['access-control-allow-credentials'], 'true');
    assert.match(String(allowedPreflight.headers['access-control-allow-headers'] || ''), /Authorization/i);
    assert.match(String(allowedPreflight.headers['access-control-allow-methods'] || ''), /POST/i);

    const unknownGet = await app.inject({
      method: 'GET',
      url: '/api/clubs/auth/providers',
      headers: { origin: 'https://evil.example' }
    });
    assert.equal(unknownGet.headers['access-control-allow-origin'], undefined);

    const unknownPreflight = await app.inject({
      method: 'OPTIONS',
      url: '/api/clubs/join',
      headers: {
        origin: 'https://evil.example',
        'access-control-request-method': 'POST'
      }
    });
    assert.equal(unknownPreflight.headers['access-control-allow-origin'], undefined);
  });
});

// ── 4. Local profiles, clubs CRUD, invite join, ownership transfer & rate limiting ──

describe('Local profiles, clubs CRUD, invite join & rate limiting', () => {
  let app;

  before(async () => {
    app = await buildApp({
      logLevel: 'silent',
      distDir,
      auth: { username: 'folio', password: '' },
      clubsAuth: {
        clubSecret: 'crud-test-secret-material-0123456789',
        rateLimits: { auth: { max: 100, windowMs: 60_000 }, join: { max: 100, windowMs: 60_000 } }
      }
    });
  });

  after(() => app.close());

  test('validates local profile creation and manages full club lifecycle (create, normalized join, owner update, invite rotation, leave & ownership transfer)', async () => {
    assert.equal(
      (await app.inject({ method: 'POST', url: '/api/clubs/auth/local', payload: { display_name: '   ' } })).statusCode,
      400
    );
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: '/api/clubs/auth/local',
          payload: { display_name: 'Bad Color', avatar_color: 'javascript:1' }
        })
      ).statusCode,
      400
    );

    const alice = await createLocalUser(app, 'Alice', '#c85a32');
    const bob = await createLocalUser(app, 'Bob', '#2e6b9e');
    const eve = await createLocalUser(app, 'Eve', '#7c4d8b');

    const created = await app.inject({
      method: 'POST',
      url: '/api/clubs',
      headers: alice.headers,
      payload: {
        name: 'Midnight Readers',
        description: 'Slow classics every autumn',
        current_book_title: 'Dracula',
        current_book_author: 'Bram Stoker',
        pace_label: '3 chapters / week'
      }
    });
    assert.equal(created.statusCode, 201);
    const club = created.json();
    assert.equal(club.name, 'Midnight Readers');
    assert.equal(club.member_count, 1);
    assert.equal(club.my_role, 'owner');
    assert.equal(club.my_progress_pct, 0);
    assert.match(club.invite_code, /^[A-Z2-9-]+$/);

    const eveList = await app.inject({ method: 'GET', url: '/api/clubs', headers: eve.headers });
    assert.equal(eveList.statusCode, 200);
    assert.deepEqual(eveList.json(), []);

    // Join using lowercase + stripped hyphens + surrounding whitespace
    const normalizedVariant = `  ${club.invite_code.replace(/-/g, '').toLowerCase()}  `;
    const bobJoin = await app.inject({
      method: 'POST',
      url: '/api/clubs/join',
      headers: bob.headers,
      payload: { invite_code: normalizedVariant }
    });
    assert.equal(bobJoin.statusCode, 200);
    assert.equal(bobJoin.json().id, club.id);
    assert.equal(bobJoin.json().member_count, 2);
    assert.equal(bobJoin.json().my_role, 'member');

    // Idempotent re-join does not duplicate member
    const bobRejoin = await app.inject({
      method: 'POST',
      url: '/api/clubs/join',
      headers: bob.headers,
      payload: { invite_code: club.invite_code }
    });
    assert.equal(bobRejoin.statusCode, 200);
    assert.equal(bobRejoin.json().member_count, 2);

    // Invalid invite code
    const badJoin = await app.inject({
      method: 'POST',
      url: '/api/clubs/join',
      headers: eve.headers,
      payload: { invite_code: 'ZZZZ-ZZZZ' }
    });
    assert.equal(badJoin.statusCode, 404);

    // Update club: member gets 403, owner gets 200, unsafe cover URL rejected with 400
    const bobPatch = await app.inject({
      method: 'PATCH',
      url: `/api/clubs/${club.id}`,
      headers: bob.headers,
      payload: { name: 'Hostile Takeover' }
    });
    assert.equal(bobPatch.statusCode, 403);

    const badCover = await app.inject({
      method: 'PATCH',
      url: `/api/clubs/${club.id}`,
      headers: alice.headers,
      payload: { current_book_cover_url: 'javascript:alert(1)' }
    });
    assert.equal(badCover.statusCode, 400);

    const oldInvite = club.invite_code;
    const rotated = await app.inject({
      method: 'PATCH',
      url: `/api/clubs/${club.id}`,
      headers: alice.headers,
      payload: { name: 'Autumn Classics', rotate_invite_code: true }
    });
    assert.equal(rotated.statusCode, 200);
    assert.equal(rotated.json().name, 'Autumn Classics');
    const newInvite = rotated.json().invite_code;
    assert.notEqual(newInvite, oldInvite);

    // Old invite stops working; new invite works
    const staleJoin = await app.inject({
      method: 'POST',
      url: '/api/clubs/join',
      headers: eve.headers,
      payload: { invite_code: oldInvite }
    });
    assert.equal(staleJoin.statusCode, 404);

    const eveJoin = await app.inject({
      method: 'POST',
      url: '/api/clubs/join',
      headers: eve.headers,
      payload: { invite_code: newInvite }
    });
    assert.equal(eveJoin.statusCode, 200);
    assert.equal(eveJoin.json().member_count, 3);

    // Owner Alice leaves -> ownership transfers to oldest remaining member (Bob, who joined before Eve)
    const aliceLeaves = await app.inject({
      method: 'DELETE',
      url: `/api/clubs/${club.id}/membership`,
      headers: alice.headers
    });
    assert.equal(aliceLeaves.statusCode, 200);
    assert.deepEqual(aliceLeaves.json(), { ok: true, club_deleted: false });

    const bobNowOwner = await app.inject({
      method: 'PATCH',
      url: `/api/clubs/${club.id}`,
      headers: bob.headers,
      payload: { pace_label: '4 chapters / week' }
    });
    assert.equal(bobNowOwner.statusCode, 200);
    assert.equal(bobNowOwner.json().my_role, 'owner');
    assert.equal(bobNowOwner.json().pace_label, '4 chapters / week');

    // Eve leaves, then Bob (last member) leaves -> club is deleted
    const eveLeaves = await app.inject({
      method: 'DELETE',
      url: `/api/clubs/${club.id}/membership`,
      headers: eve.headers
    });
    assert.equal(eveLeaves.statusCode, 200);
    assert.deepEqual(eveLeaves.json(), { ok: true, club_deleted: false });

    const bobLeaves = await app.inject({
      method: 'DELETE',
      url: `/api/clubs/${club.id}/membership`,
      headers: bob.headers
    });
    assert.equal(bobLeaves.statusCode, 200);
    assert.deepEqual(bobLeaves.json(), { ok: true, club_deleted: true });

    const joinDeleted = await app.inject({
      method: 'POST',
      url: '/api/clubs/join',
      headers: alice.headers,
      payload: { invite_code: newInvite }
    });
    assert.equal(joinDeleted.statusCode, 404);
  });

  test('rate limits POST /api/clubs/auth/local and POST /api/clubs/join with 429 + Retry-After per IP', async () => {
    const rlApp = await buildApp({
      logLevel: 'silent',
      distDir,
      auth: { username: 'folio', password: '' },
      clubsAuth: {
        clubSecret: 'rate-limit-test-secret-0123456789',
        rateLimits: {
          auth: { max: 3, windowMs: 60_000 },
          join: { max: 3, windowMs: 60_000 }
        }
      }
    });

    try {
      const authIp = '10.20.30.1';
      for (let i = 0; i < 3; i++) {
        const res = await rlApp.inject({
          method: 'POST',
          url: '/api/clubs/auth/local',
          payload: { display_name: `Burst ${i}` },
          remoteAddress: authIp
        });
        assert.equal(res.statusCode, 200);
      }
      const authLimited = await rlApp.inject({
        method: 'POST',
        url: '/api/clubs/auth/local',
        payload: { display_name: 'Burst 4' },
        remoteAddress: authIp
      });
      assert.equal(authLimited.statusCode, 429);
      assert.ok(Number(authLimited.headers['retry-after']) > 0, 'Retry-After header set on 429');

      // Different IP is completely unaffected
      const otherAuthUser = await createLocalUser(rlApp, 'Unaffected IP', undefined, { remoteAddress: '10.20.30.2' });

      const joinIp = '10.20.30.3';
      for (let i = 0; i < 3; i++) {
        const miss = await rlApp.inject({
          method: 'POST',
          url: '/api/clubs/join',
          headers: otherAuthUser.headers,
          payload: { invite_code: `BAD0-000${i}` },
          remoteAddress: joinIp
        });
        assert.equal(miss.statusCode, 404);
      }
      const joinLimited = await rlApp.inject({
        method: 'POST',
        url: '/api/clubs/join',
        headers: otherAuthUser.headers,
        payload: { invite_code: 'BAD0-9999' },
        remoteAddress: joinIp
      });
      assert.equal(joinLimited.statusCode, 429);
      assert.ok(Number(joinLimited.headers['retry-after']) > 0, 'Retry-After header set on join 429');

      const otherJoinIp = await rlApp.inject({
        method: 'POST',
        url: '/api/clubs/join',
        headers: otherAuthUser.headers,
        payload: { invite_code: 'BAD0-9999' },
        remoteAddress: '10.20.30.4'
      });
      assert.equal(otherJoinIp.statusCode, 404, 'different IP is not rate-limited');
    } finally {
      await rlApp.close();
    }
  });
});

// ── 5. Strict cross-club membership isolation (zero IDOR) ──

describe('Strict cross-club membership isolation (zero IDOR)', () => {
  let app;

  before(async () => {
    app = await buildApp({
      logLevel: 'silent',
      distDir,
      auth: { username: 'folio', password: '' },
      clubsAuth: {
        clubSecret: 'idor-isolation-secret-0123456789',
        rateLimits: { auth: { max: 100, windowMs: 60_000 }, join: { max: 100, windowMs: 60_000 } }
      }
    });
  });

  after(() => app.close());

  test('non-member Eve gets 404 on every :id route and cross-club resource mismatches return 404', async () => {
    const alice = await createLocalUser(app, 'Alice A');
    const bob = await createLocalUser(app, 'Bob B');
    const eve = await createLocalUser(app, 'Eve Outsider');

    // Club A (Alice) + resources
    const clubA = (
      await app.inject({ method: 'POST', url: '/api/clubs', headers: alice.headers, payload: { name: 'Club A' } })
    ).json();
    const threadA = (
      await app.inject({
        method: 'POST',
        url: `/api/clubs/${clubA.id}/threads`,
        headers: alice.headers,
        payload: { title: 'Thread A' }
      })
    ).json();
    const pollA = (
      await app.inject({
        method: 'POST',
        url: `/api/clubs/${clubA.id}/polls`,
        headers: alice.headers,
        payload: { title: 'Poll A', options: [{ title: 'Book A1' }] }
      })
    ).json();
    const optionA = pollA.options[0];
    const copyA = (
      await app.inject({
        method: 'POST',
        url: `/api/clubs/${clubA.id}/copies`,
        headers: alice.headers,
        payload: { title: 'Copy A' }
      })
    ).json();

    // Club B (Bob) + resources
    const clubB = (
      await app.inject({ method: 'POST', url: '/api/clubs', headers: bob.headers, payload: { name: 'Club B' } })
    ).json();
    const threadB = (
      await app.inject({
        method: 'POST',
        url: `/api/clubs/${clubB.id}/threads`,
        headers: bob.headers,
        payload: { title: 'Thread B' }
      })
    ).json();
    const pollB = (
      await app.inject({
        method: 'POST',
        url: `/api/clubs/${clubB.id}/polls`,
        headers: bob.headers,
        payload: { title: 'Poll B', options: [{ title: 'Book B1' }] }
      })
    ).json();
    const optionB = pollB.options[0];
    const copyB = (
      await app.inject({
        method: 'POST',
        url: `/api/clubs/${clubB.id}/copies`,
        headers: bob.headers,
        payload: { title: 'Copy B' }
      })
    ).json();

    // Every single :id route must return 404 for non-member Eve
    const eveChecks = [
      { method: 'GET', url: `/api/clubs/${clubA.id}` },
      { method: 'PATCH', url: `/api/clubs/${clubA.id}`, payload: { name: 'Pwned' } },
      { method: 'DELETE', url: `/api/clubs/${clubA.id}/membership` },
      { method: 'PUT', url: `/api/clubs/${clubA.id}/progress`, payload: { progress_pct: 50 } },
      { method: 'GET', url: `/api/clubs/${clubA.id}/threads` },
      { method: 'POST', url: `/api/clubs/${clubA.id}/threads`, payload: { title: 'Intruder' } },
      { method: 'GET', url: `/api/clubs/${clubA.id}/threads/${threadA.id}/messages` },
      { method: 'POST', url: `/api/clubs/${clubA.id}/threads/${threadA.id}/messages`, payload: { body: 'Hi' } },
      { method: 'GET', url: `/api/clubs/${clubA.id}/events` },
      { method: 'GET', url: `/api/clubs/${clubA.id}/polls` },
      { method: 'POST', url: `/api/clubs/${clubA.id}/polls`, payload: { title: 'Intruder Poll' } },
      { method: 'POST', url: `/api/clubs/${clubA.id}/polls/${pollA.id}/options`, payload: { title: 'Opt' } },
      { method: 'POST', url: `/api/clubs/${clubA.id}/polls/${pollA.id}/vote`, payload: { option_id: optionA.id } },
      { method: 'POST', url: `/api/clubs/${clubA.id}/polls/${pollA.id}/vote`, payload: { option_id: null } },
      { method: 'DELETE', url: `/api/clubs/${clubA.id}/polls/${pollA.id}/vote` },
      { method: 'POST', url: `/api/clubs/${clubA.id}/polls/${pollA.id}/close`, payload: {} },
      { method: 'POST', url: `/api/clubs/${clubA.id}/polls/${pollA.id}/promote`, payload: { option_id: optionA.id } },
      { method: 'GET', url: `/api/clubs/${clubA.id}/copies` },
      { method: 'POST', url: `/api/clubs/${clubA.id}/copies`, payload: { title: 'Intruder Copy' } },
      { method: 'PATCH', url: `/api/clubs/${clubA.id}/copies/${copyA.id}`, payload: { status: 'requested' } }
    ];

    for (const req of eveChecks) {
      const res = await app.inject({ ...req, headers: eve.headers });
      assert.equal(res.statusCode, 404, `Eve ${req.method} ${req.url}: expected 404, got ${res.statusCode}`);
    }

    // Cross-club resource mismatch: Alice (owner of Club A) passes Club B's resource IDs under Club A
    const crossClubChecks = [
      { method: 'GET', url: `/api/clubs/${clubA.id}/threads/${threadB.id}/messages` },
      { method: 'POST', url: `/api/clubs/${clubA.id}/threads/${threadB.id}/messages`, payload: { body: 'Leak?' } },
      { method: 'POST', url: `/api/clubs/${clubA.id}/polls/${pollB.id}/options`, payload: { title: 'Inject' } },
      { method: 'POST', url: `/api/clubs/${clubA.id}/polls/${pollB.id}/vote`, payload: { option_id: optionB.id } },
      { method: 'POST', url: `/api/clubs/${clubA.id}/polls/${pollB.id}/vote`, payload: { option_id: null } },
      { method: 'DELETE', url: `/api/clubs/${clubA.id}/polls/${pollB.id}/vote` },
      { method: 'POST', url: `/api/clubs/${clubA.id}/polls/${pollB.id}/close`, payload: {} },
      { method: 'POST', url: `/api/clubs/${clubA.id}/polls/${pollA.id}/vote`, payload: { option_id: optionB.id } },
      { method: 'POST', url: `/api/clubs/${clubA.id}/polls/${pollB.id}/promote`, payload: {} },
      { method: 'POST', url: `/api/clubs/${clubA.id}/polls/${pollA.id}/promote`, payload: { option_id: optionB.id } },
      { method: 'PATCH', url: `/api/clubs/${clubA.id}/copies/${copyB.id}`, payload: { status: 'requested' } }
    ];

    for (const req of crossClubChecks) {
      const res = await app.inject({ ...req, headers: alice.headers });
      assert.equal(res.statusCode, 404, `Alice cross-club ${req.method} ${req.url}: expected 404, got ${res.statusCode}`);
    }

    // Bob belongs to both clubs but only owns B. Owner-only routes check his role in A first.
    const bobJoinsA = await app.inject({
      method: 'POST',
      url: '/api/clubs/join',
      headers: bob.headers,
      payload: { invite_code: clubA.invite_code }
    });
    assert.equal(bobJoinsA.statusCode, 200);

    for (const req of crossClubChecks) {
      const res = await app.inject({ ...req, headers: bob.headers });
      const ownerOnly = req.url.endsWith('/promote') || req.url.endsWith('/close');
      assert.equal(res.statusCode, ownerOnly ? 403 : 404, `Bob dual-member cross-club ${req.method} ${req.url}`);
    }
  });
});

// ── 6. Spoiler-gated threads & messages ──

describe('Spoiler-gated threads and messages', () => {
  let app;

  before(async () => {
    app = await buildApp({
      logLevel: 'silent',
      distDir,
      auth: { username: 'folio', password: '' },
      clubsAuth: {
        clubSecret: 'spoiler-gating-secret-0123456789',
        rateLimits: { auth: { max: 100, windowMs: 60_000 }, join: { max: 100, windowMs: 60_000 } }
      }
    });
  });

  after(() => app.close());

  test('locks threads above caller progress, redacts spoilers server-side, keeps author visible, and unlocks on progress update', async () => {
    const alice = await createLocalUser(app, 'Alice Ahead');
    const bob = await createLocalUser(app, 'Bob Behind');

    const club = (
      await app.inject({ method: 'POST', url: '/api/clubs', headers: alice.headers, payload: { name: 'Spoiler Club' } })
    ).json();
    await app.inject({
      method: 'POST',
      url: '/api/clubs/join',
      headers: bob.headers,
      payload: { invite_code: club.invite_code }
    });

    // Alice at 60%, Bob at 20%
    const aliceProg = await app.inject({
      method: 'PUT',
      url: `/api/clubs/${club.id}/progress`,
      headers: alice.headers,
      payload: { progress_pct: 60, current_chapter: 'Ch 12', status: 'reading' }
    });
    assert.equal(aliceProg.statusCode, 200);
    assert.equal(aliceProg.json().progress_pct, 60);

    const bobProg = await app.inject({
      method: 'PUT',
      url: `/api/clubs/${club.id}/progress`,
      headers: bob.headers,
      payload: { progress_pct: 20, current_chapter: 'Ch 4', status: 'reading' }
    });
    assert.equal(bobProg.statusCode, 200);
    assert.equal(bobProg.json().progress_pct, 20);

    const openThread = (
      await app.inject({
        method: 'POST',
        url: `/api/clubs/${club.id}/threads`,
        headers: alice.headers,
        payload: { title: 'General Chat', kind: 'discussion', min_progress_pct: 0 }
      })
    ).json();

    const midThreadRes = await app.inject({
      method: 'POST',
      url: `/api/clubs/${club.id}/threads`,
      headers: alice.headers,
      payload: { title: 'Halfway Checkpoint', kind: 'checkpoint', min_progress_pct: 50 }
    });
    assert.equal(midThreadRes.statusCode, 201);
    const midThread = midThreadRes.json();

    // Thread locked flags reflect caller progress
    const bobThreads = (await app.inject({ method: 'GET', url: `/api/clubs/${club.id}/threads`, headers: bob.headers })).json();
    const aliceThreads = (await app.inject({ method: 'GET', url: `/api/clubs/${club.id}/threads`, headers: alice.headers })).json();

    assert.equal(bobThreads.find((t) => t.id === openThread.id).locked, false);
    assert.equal(bobThreads.find((t) => t.id === midThread.id).locked, true);
    assert.equal(aliceThreads.find((t) => t.id === midThread.id).locked, false);

    // Lower Alice to 10% to prove the author always sees their own spoiler message
    await app.inject({
      method: 'PUT',
      url: `/api/clubs/${club.id}/progress`,
      headers: alice.headers,
      payload: { progress_pct: 10 }
    });

    const msgRes = await app.inject({
      method: 'POST',
      url: `/api/clubs/${club.id}/threads/${openThread.id}/messages`,
      headers: alice.headers,
      payload: {
        body: 'The detective was the narrator all along!',
        min_progress_pct: 40,
        quote_text: 'I set down my pen in silence.',
        quote_chapter: 'Chapter 8'
      }
    });
    assert.equal(msgRes.statusCode, 201);

    await app.inject({
      method: 'POST',
      url: `/api/clubs/${club.id}/threads/${midThread.id}/messages`,
      headers: alice.headers,
      payload: {
        body: 'Halfway checkpoint reveal!',
        min_progress_pct: 0
      }
    });

    // Bob (20%) sees redacted spoiler in openThread (40%) and midThread (50%)
    const bobOpenMsgsRes = await app.inject({
      method: 'GET',
      url: `/api/clubs/${club.id}/threads/${openThread.id}/messages`,
      headers: bob.headers
    });
    assert.equal(bobOpenMsgsRes.statusCode, 200);
    assert.equal(bobOpenMsgsRes.body.includes('detective'), false, 'redacted body must never leave the server');
    assert.equal(bobOpenMsgsRes.body.includes('set down my pen'), false, 'redacted quote must never leave the server');
    const bobMsg = bobOpenMsgsRes.json()[0];
    assert.equal(bobMsg.spoiler_hidden, true);
    assert.equal(bobMsg.body, '');
    assert.equal(bobMsg.quote_text, '');
    assert.equal(bobMsg.quote_chapter, '');

    const bobMidMsgs = (
      await app.inject({
        method: 'GET',
        url: `/api/clubs/${club.id}/threads/${midThread.id}/messages`,
        headers: bob.headers
      })
    ).json();
    assert.equal(bobMidMsgs[0].spoiler_hidden, true);
    assert.equal(bobMidMsgs[0].body, '');

    // Author Alice (even at 10%) sees her own full message unredacted
    const aliceOpenMsgs = (
      await app.inject({
        method: 'GET',
        url: `/api/clubs/${club.id}/threads/${openThread.id}/messages`,
        headers: alice.headers
      })
    ).json();
    assert.equal(aliceOpenMsgs[0].spoiler_hidden, false);
    assert.equal(aliceOpenMsgs[0].body, 'The detective was the narrator all along!');
    assert.equal(aliceOpenMsgs[0].quote_text, 'I set down my pen in silence.');
    assert.equal(aliceOpenMsgs[0].quote_chapter, 'Chapter 8');

    // Bob advances to 50% -> both openThread (40%) message and midThread (50%) unlock
    const bobCatchUp = await app.inject({
      method: 'PUT',
      url: `/api/clubs/${club.id}/progress`,
      headers: bob.headers,
      payload: { progress_pct: 50, current_chapter: 'Ch 10' }
    });
    assert.equal(bobCatchUp.statusCode, 200);

    const bobThreadsUnlocked = (
      await app.inject({ method: 'GET', url: `/api/clubs/${club.id}/threads`, headers: bob.headers })
    ).json();
    assert.equal(bobThreadsUnlocked.find((t) => t.id === midThread.id).locked, false);

    const bobOpenUnlocked = (
      await app.inject({
        method: 'GET',
        url: `/api/clubs/${club.id}/threads/${openThread.id}/messages`,
        headers: bob.headers
      })
    ).json();
    assert.equal(bobOpenUnlocked[0].spoiler_hidden, false);
    assert.equal(bobOpenUnlocked[0].body, 'The detective was the narrator all along!');
    assert.equal(bobOpenUnlocked[0].quote_text, 'I set down my pen in silence.');
    assert.equal(bobOpenUnlocked[0].quote_chapter, 'Chapter 8');

    const bobMidUnlocked = (
      await app.inject({
        method: 'GET',
        url: `/api/clubs/${club.id}/threads/${midThread.id}/messages`,
        headers: bob.headers
      })
    ).json();
    assert.equal(bobMidUnlocked[0].spoiler_hidden, false);
    assert.equal(bobMidUnlocked[0].body, 'Halfway checkpoint reveal!');
  });
});

// ── 7. Live SSE stream (GET /api/clubs/:id/events) ──

describe('Live SSE stream', () => {
  test('emits ready, spoiler-redacted message_created per subscriber, member_updated, poll events, and cleans up on disconnect', async () => {
    const sseApp = await buildApp({
      logLevel: 'silent',
      distDir,
      auth: { username: 'folio', password: '' },
      clubsAuth: {
        clubSecret: 'sse-live-test-secret-material-0123456789',
        rateLimits: { auth: { max: 100, windowMs: 60_000 }, join: { max: 100, windowMs: 60_000 } }
      }
    });

    let bobSse;
    let charlieSse;
    try {
      const baseUrl = await sseApp.listen({ port: 0, host: '127.0.0.1' });

      const alice = await createLocalUser(sseApp, 'Alice SSE');
      const bob = await createLocalUser(sseApp, 'Bob Behind SSE');
      const charlie = await createLocalUser(sseApp, 'Charlie Ahead SSE');

      const club = (
        await sseApp.inject({ method: 'POST', url: '/api/clubs', headers: alice.headers, payload: { name: 'Live SSE Club' } })
      ).json();
      await sseApp.inject({
        method: 'POST',
        url: '/api/clubs/join',
        headers: bob.headers,
        payload: { invite_code: club.invite_code }
      });
      await sseApp.inject({
        method: 'POST',
        url: '/api/clubs/join',
        headers: charlie.headers,
        payload: { invite_code: club.invite_code }
      });

      await sseApp.inject({
        method: 'PUT',
        url: `/api/clubs/${club.id}/progress`,
        headers: bob.headers,
        payload: { progress_pct: 10 }
      });
      await sseApp.inject({
        method: 'PUT',
        url: `/api/clubs/${club.id}/progress`,
        headers: charlie.headers,
        payload: { progress_pct: 70 }
      });

      const thread = (
        await sseApp.inject({
          method: 'POST',
          url: `/api/clubs/${club.id}/threads`,
          headers: alice.headers,
          payload: { title: 'Live Thread', min_progress_pct: 0 }
        })
      ).json();

      bobSse = await openSseClient(baseUrl, club.id, bob.token);
      charlieSse = await openSseClient(baseUrl, club.id, charlie.token);

      assert.match(String(bobSse.headers['content-type'] || ''), /text\/event-stream/i);
      assert.equal(bobSse.headers['content-security-policy'], "default-src 'none'; frame-ancestors 'none'");
      assert.equal(bobSse.headers['cache-control'], 'private, no-cache, no-store, no-transform');
      assert.equal(bobSse.headers['cross-origin-resource-policy'], 'same-origin');
      const bobReady = await waitFor(() => bobSse.events.find((e) => e.event === 'ready'), 5000, 'bob ready');
      const charlieReady = await waitFor(() => charlieSse.events.find((e) => e.event === 'ready'), 5000, 'charlie ready');
      assert.equal(bobReady.data.club_id, club.id);
      assert.equal(bobReady.data.profile_id, bob.profile.id);
      assert.equal(charlieReady.data.profile_id, charlie.profile.id);

      // Alice posts a spoiler-gated message (50% threshold)
      const spoilerText = 'The hidden island sinks in chapter 19!';
      const postRes = await sseApp.inject({
        method: 'POST',
        url: `/api/clubs/${club.id}/threads/${thread.id}/messages`,
        headers: alice.headers,
        payload: {
          body: spoilerText,
          min_progress_pct: 50,
          quote_text: 'Waves swallowed the lighthouse.',
          quote_chapter: 'Chapter 19'
        }
      });
      assert.equal(postRes.statusCode, 201);

      const bobMsgEvt = await waitFor(() => bobSse.events.find((e) => e.event === 'message_created'), 5000, 'bob message_created');
      const charlieMsgEvt = await waitFor(
        () => charlieSse.events.find((e) => e.event === 'message_created'),
        5000,
        'charlie message_created'
      );

      const bobMsg = bobMsgEvt.data?.message ?? bobMsgEvt.data;
      const charlieMsg = charlieMsgEvt.data?.message ?? charlieMsgEvt.data;

      assert.equal(bobMsg.spoiler_hidden, true, 'Bob (10%) receives spoiler-redacted SSE message');
      assert.equal(bobMsg.body, '');
      assert.equal(bobMsg.quote_text, '');
      assert.equal(bobMsg.quote_chapter, '');
      assert.equal(JSON.stringify(bobMsgEvt.data).includes(spoilerText), false);

      assert.equal(charlieMsg.spoiler_hidden, false, 'Charlie (70%) receives full SSE message');
      assert.equal(charlieMsg.body, spoilerText);
      assert.equal(charlieMsg.quote_text, 'Waves swallowed the lighthouse.');

      // Progress update emits member_updated
      await sseApp.inject({
        method: 'PUT',
        url: `/api/clubs/${club.id}/progress`,
        headers: bob.headers,
        payload: { progress_pct: 35, current_chapter: 'Ch 7' }
      });
      const progEvt = await waitFor(
        () => charlieSse.events.find((e) => e.event === 'member_updated'),
        5000,
        'member_updated'
      );
      assert.equal(progEvt.data.club_id, club.id);
      assert.equal(progEvt.data.profile_id, bob.profile.id);
      assert.equal(progEvt.data.progress_pct, 35);
      assert.equal(progEvt.data.current_chapter, 'Ch 7');

      // A promotion updates both the poll and the club's current pick.
      const poll = (
        await sseApp.inject({
          method: 'POST',
          url: `/api/clubs/${club.id}/polls`,
          headers: alice.headers,
          payload: { title: 'November Read', options: [{ title: 'Frankenstein', author: 'Mary Shelley' }] }
        })
      ).json();
      const pollCreatedEvt = await waitFor(
        () => charlieSse.events.find((e) => e.event === 'poll_updated'),
        5000,
        'poll_updated on creation'
      );
      assert.equal(pollCreatedEvt.data.id, poll.id);
      assert.equal(pollCreatedEvt.data.title, 'November Read');
      assert.equal(pollCreatedEvt.data.my_vote_option_id, null);

      const promoted = await sseApp.inject({
        method: 'POST',
        url: `/api/clubs/${club.id}/polls/${poll.id}/promote`,
        headers: alice.headers,
        payload: {}
      });
      assert.equal(promoted.statusCode, 200);
      const pollPromotedEvt = await waitFor(
        () => charlieSse.events.find((e) => e.event === 'poll_updated' && e.data.is_closed),
        5000,
        'poll_updated on promotion'
      );
      assert.equal(pollPromotedEvt.data.club_id, club.id);
      assert.equal(pollPromotedEvt.data.poll_id, poll.id);
      assert.equal(pollPromotedEvt.data.my_vote_option_id, null);
      await waitFor(() => charlieSse.events.find((e) => e.event === 'club_updated'), 5000, 'club_updated');
      const pickUpdate = charlieSse.events.find((e) => e.event === 'pick_updated').data;
      assert.equal(pickUpdate.current_book_title, 'Frankenstein');
      assert.deepEqual(pickUpdate.current_pick, promoted.json().club.current_pick);
      for (const { event, data } of charlieSse.events) {
        assert.equal(data.type, event);
        assert.equal(data.club_id, club.id);
      }
    } finally {
      bobSse?.close();
      charlieSse?.close();
      await sseApp.close();
    }
  });

  test('server shutdown closes active SSE streams cleanly without hanging', async () => {
    const sseApp = await buildApp({
      logLevel: 'silent',
      distDir,
      auth: { username: 'folio', password: '' },
      clubsAuth: { clubSecret: 'sse-shutdown-secret-material-0123456789' }
    });
    let client;
    try {
      const baseUrl = await sseApp.listen({ port: 0, host: '127.0.0.1' });
      const alice = await createLocalUser(sseApp, 'Shutdown Alice');
      const club = (
        await sseApp.inject({ method: 'POST', url: '/api/clubs', headers: alice.headers, payload: { name: 'Shutdown Club' } })
      ).json();
      client = await openSseClient(baseUrl, club.id, alice.token);
      await waitFor(() => client.events.find((e) => e.event === 'ready'), 5000, 'shutdown ready');
      // Close app while client is still open — onClose hook must end active SSE streams cleanly
      await sseApp.close();
    } finally {
      client?.close();
      await sseApp.close().catch(() => {});
    }
  });
});

// ── 8. Polls, voting & promotion ──

describe('Polls, voting and promotion', () => {
  let app;

  before(async () => {
    app = await buildApp({
      logLevel: 'silent',
      distDir,
      auth: { username: 'folio', password: '' },
      clubsAuth: {
        clubSecret: 'polls-test-secret-material-0123456789',
        rateLimits: { auth: { max: 100, windowMs: 60_000 }, join: { max: 100, windowMs: 60_000 } }
      }
    });
  });

  after(() => app.close());

  test('club detail, create, vote, repeated DELETE and close return the same canonical poll shape', async () => {
    const host = await createLocalUser(app, 'Contract Host');
    const member = await createLocalUser(app, 'Contract Voter');
    const club = (await app.inject({
      method: 'POST', url: '/api/clubs', headers: host.headers, payload: { name: 'Contract Club' }
    })).json();
    const url = `/api/clubs/${club.id}`;
    const request = async (user, method, path, payload, status = 200) => {
      const res = await app.inject({ method, url: url + path, headers: user.headers, payload });
      assert.equal(res.statusCode, status, res.body);
      return res.json();
    };
    const joined = await app.inject({
      method: 'POST', url: '/api/clubs/join', headers: member.headers, payload: { invite_code: club.invite_code }
    });
    assert.equal(joined.statusCode, 200);
    const title = "Next month's club pick?";
    const book = { title: 'Jane Eyre', author: 'Charlotte Brontë', cover_url: '/covers/janeeyre.jpg' };
    const created = await request(host, 'POST', '/polls', { title, options: [book] }, 201);
    const optionId = created.options[0].id;
    const path = `/polls/${created.id}`;
    assert.equal(new Date(created.created_at).toISOString(), created.created_at);
    const empty = {
      id: created.id,
      club_id: club.id,
      title,
      status: 'open',
      is_closed: false,
      my_vote_option_id: null,
      created_at: created.created_at,
      closes_at: null,
      options: [{ id: optionId, ...book, vote_count: 0, voter_ids: [], voted_by_me: false }]
    };
    assert.deepEqual(created, empty);

    const vote = { option_id: optionId };
    const hostVote = {
      ...empty,
      my_vote_option_id: optionId,
      options: [{ id: optionId, ...book, vote_count: 1, voter_ids: [host.profile.id], voted_by_me: true }]
    };
    assert.deepEqual(await request(host, 'POST', path + '/vote', vote), hostVote);
    const both = {
      ...hostVote,
      options: [{ ...hostVote.options[0], vote_count: 2, voter_ids: [host.profile.id, member.profile.id].sort() }]
    };
    assert.deepEqual(await request(member, 'POST', path + '/vote', vote), both);
    assert.deepEqual((await request(host, 'GET', '')).polls, [both]);

    const memberView = { ...empty, options: [{ ...hostVote.options[0], voted_by_me: false }] };
    assert.deepEqual(await request(member, 'DELETE', path + '/vote'), memberView);
    assert.deepEqual(await request(member, 'DELETE', path + '/vote'), memberView);
    assert.deepEqual((await request(member, 'GET', '')).polls, [memberView]);
    await request(member, 'POST', path + '/close', {}, 403);
    await request(host, 'POST', '/polls/missing/close', {}, 404);
    const closed = { ...hostVote, status: 'closed', is_closed: true };
    assert.deepEqual(await request(host, 'POST', path + '/close', {}), closed);
    assert.deepEqual((await request(host, 'GET', '')).polls, [closed]);
    await request(host, 'POST', path + '/vote', vote, 409);
    await request(member, 'DELETE', path + '/vote', undefined, 409);
  });

  test('validates option URLs, switches votes without double-counting, promotes winner as owner, and locks promoted polls', async () => {
    const alice = await createLocalUser(app, 'Alice Poll Owner');
    const bob = await createLocalUser(app, 'Bob Voter');
    const charlie = await createLocalUser(app, 'Charlie Voter');

    const club = (
      await app.inject({
        method: 'POST',
        url: '/api/clubs',
        headers: alice.headers,
        payload: { name: 'Poll Club', pace_label: '3 chapters / week' }
      })
    ).json();
    assert.equal(club.current_pick, null);
    for (const member of [bob, charlie]) {
      await app.inject({
        method: 'POST',
        url: '/api/clubs/join',
        headers: member.headers,
        payload: { invite_code: club.invite_code }
      });
    }

    // Reject javascript: and data: cover URLs on poll creation
    for (const badUrl of ['javascript:alert(1)', 'data:text/html,<script>1</script>']) {
      const badPoll = await app.inject({
        method: 'POST',
        url: `/api/clubs/${club.id}/polls`,
        headers: alice.headers,
        payload: { title: 'XSS Poll', options: [{ title: 'Bad Book', cover_url: badUrl }] }
      });
      assert.equal(badPoll.statusCode, 400, `poll creation rejected ${badUrl}`);
    }

    // Empty poll cannot be promoted
    const emptyPoll = (
      await app.inject({
        method: 'POST',
        url: `/api/clubs/${club.id}/polls`,
        headers: alice.headers,
        payload: { title: 'Empty Poll' }
      })
    ).json();
    const promoteEmpty = await app.inject({
      method: 'POST',
      url: `/api/clubs/${club.id}/polls/${emptyPoll.id}/promote`,
      headers: alice.headers,
      payload: {}
    });
    assert.equal(promoteEmpty.statusCode, 400);

    // Create real poll with initial option
    const createdPoll = await app.inject({
      method: 'POST',
      url: `/api/clubs/${club.id}/polls`,
      headers: alice.headers,
      payload: {
        title: 'October Pick',
        options: [
          {
            title: 'Piranesi',
            author: 'Susanna Clarke',
            cover_url: 'https://example.org/piranesi.jpg',
            isbn: '9781635575637',
            pitch: 'Infinite halls and tides'
          }
        ]
      }
    });
    assert.equal(createdPoll.statusCode, 201);
    const poll = createdPoll.json();
    const opt1 = poll.options[0];

    // Reject unsafe cover URL on add option
    const badOpt = await app.inject({
      method: 'POST',
      url: `/api/clubs/${club.id}/polls/${poll.id}/options`,
      headers: bob.headers,
      payload: { title: 'Evil Opt', cover_url: 'javascript:alert(1)' }
    });
    assert.equal(badOpt.statusCode, 400);

    // Cast votes & switch Bob's vote cleanly (no double voting)
    const v1 = await app.inject({
      method: 'POST',
      url: `/api/clubs/${club.id}/polls/${poll.id}/vote`,
      headers: alice.headers,
      payload: { option_id: opt1.id }
    });
    assert.equal(v1.statusCode, 200);
    assert.equal(totalVotes(v1.json()), 1);
    assert.equal(v1.json().my_vote_option_id, opt1.id);

    const v2 = await app.inject({
      method: 'POST',
      url: `/api/clubs/${club.id}/polls/${poll.id}/vote`,
      headers: bob.headers,
      payload: { option_id: opt1.id }
    });
    assert.equal(v2.statusCode, 200);
    const beforeNomination = v2.json();
    assert.equal(totalVotes(beforeNomination), 2);
    assert.equal(beforeNomination.my_vote_option_id, opt1.id);

    // Nominating a second book returns the full poll with Bob's vote intact.
    const book = { title: 'Rebecca', author: 'Daphne du Maurier', cover_url: '/covers/rebecca.jpg' };
    const nomination = await app.inject({
      method: 'POST',
      url: `/api/clubs/${club.id}/polls/${poll.id}/options`,
      headers: bob.headers,
      payload: { ...book, isbn: '9780380730407' }
    });
    assert.equal(nomination.statusCode, 201);
    const nominated = nomination.json();
    assert.equal(nominated.id, poll.id);
    const opt2 = nominated.options[1];
    assert.ok(opt2.id);
    assert.deepEqual(nominated, {
      ...beforeNomination,
      options: [
        ...beforeNomination.options,
        { id: opt2.id, ...book, vote_count: 0, voter_ids: [], voted_by_me: false }
      ]
    });

    const bobSwitch = await app.inject({
      method: 'POST',
      url: `/api/clubs/${club.id}/polls/${poll.id}/vote`,
      headers: bob.headers,
      payload: { option_id: opt2.id }
    });
    assert.equal(bobSwitch.statusCode, 200);
    assert.equal(totalVotes(bobSwitch.json()), 2, 'switching vote must not double-count');
    assert.equal(bobSwitch.json().my_vote_option_id, opt2.id);
    assert.equal(bobSwitch.json().options.find((o) => o.id === opt1.id).vote_count, 1);
    assert.equal(bobSwitch.json().options.find((o) => o.id === opt2.id).vote_count, 1);

    const v3 = await app.inject({
      method: 'POST',
      url: `/api/clubs/${club.id}/polls/${poll.id}/vote`,
      headers: charlie.headers,
      payload: { option_id: opt2.id }
    });
    assert.equal(v3.statusCode, 200);
    assert.equal(totalVotes(v3.json()), 3);
    assert.equal(v3.json().options.find((o) => o.id === opt2.id).vote_count, 2);

    // GET polls reflects votes and caller's my_vote_option_id
    const listPolls = await app.inject({ method: 'GET', url: `/api/clubs/${club.id}/polls`, headers: alice.headers });
    assert.equal(listPolls.statusCode, 200);
    const listed = listPolls.json().find((p) => p.id === poll.id);
    assert.equal(totalVotes(listed), 3);
    assert.equal(listed.my_vote_option_id, opt1.id);

    // Non-owner promotion rejected with 403
    const memberPromote = await app.inject({
      method: 'POST',
      url: `/api/clubs/${club.id}/polls/${poll.id}/promote`,
      headers: bob.headers,
      payload: {}
    });
    assert.equal(memberPromote.statusCode, 403);

    // Owner promotes highest-voted winner (Rebecca)
    const promoted = await app.inject({
      method: 'POST',
      url: `/api/clubs/${club.id}/polls/${poll.id}/promote`,
      headers: alice.headers,
      payload: {}
    });
    assert.equal(promoted.statusCode, 200);
    const result = promoted.json();
    assert.deepEqual(Object.keys(result).sort(), ['club', 'poll']);
    assert.deepEqual(result.poll, { ...listed, status: 'closed', is_closed: true });
    const updatedClub = result.club;
    assert.equal(updatedClub.id, club.id);
    assert.equal(db.prepare('SELECT promoted_option_id FROM club_polls WHERE id = ?').get(poll.id).promoted_option_id, opt2.id);
    const detail = await app.inject({ method: 'GET', url: `/api/clubs/${club.id}`, headers: bob.headers });
    assert.equal(detail.statusCode, 200);
    for (const responseClub of [updatedClub, detail.json()]) {
      assert.equal(responseClub.current_book_title, book.title);
      assert.equal(responseClub.current_book_author, book.author);
      assert.equal(responseClub.current_book_cover_url, book.cover_url);
      assert.equal(responseClub.current_book_isbn, '9780380730407');
      assert.deepEqual(responseClub.current_pick, {
        id: `pick-${club.id}`,
        ...book,
        isbn: '9780380730407',
        checkpoint_label: '3 chapters / week'
      });
    }

    const clubsAfter = (await app.inject({ method: 'GET', url: '/api/clubs', headers: alice.headers })).json();
    assert.equal(clubsAfter.find((c) => c.id === club.id).current_book_title, 'Rebecca');

    // Voting, adding options, and re-promoting on a promoted poll all fail with 409
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: `/api/clubs/${club.id}/polls/${poll.id}/vote`,
          headers: alice.headers,
          payload: { option_id: opt1.id }
        })
      ).statusCode,
      409
    );
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: `/api/clubs/${club.id}/polls/${poll.id}/options`,
          headers: alice.headers,
          payload: { title: 'Too Late' }
        })
      ).statusCode,
      409
    );
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: `/api/clubs/${club.id}/polls/${poll.id}/promote`,
          headers: alice.headers,
          payload: {}
        })
      ).statusCode,
      409
    );
  });

  test('supports native poll unvoting via toggle POST, null/empty POST, and DELETE with SSE sync and closed-poll guards', async () => {
    const unvoteApp = await buildApp({
      logLevel: 'silent',
      distDir,
      mode: 'clubs',
      auth: { username: 'folio', password: '' },
      clubsAuth: {
        clubSecret: 'poll-unvote-test-secret-material-0123456789',
        rateLimits: { auth: { max: 100, windowMs: 60_000 }, join: { max: 100, windowMs: 60_000 }, write: { max: 500, windowMs: 60_000 } }
      }
    });

    let aliceSse;
    try {
      const baseUrl = await unvoteApp.listen({ port: 0, host: '127.0.0.1' });

      const alice = await createLocalUser(unvoteApp, 'Alice Unvote Owner');
      const bob = await createLocalUser(unvoteApp, 'Bob Unvoter');
      const eve = await createLocalUser(unvoteApp, 'Eve Outsider');

      const club = (
        await unvoteApp.inject({ method: 'POST', url: '/api/clubs', headers: alice.headers, payload: { name: 'Unvote Club' } })
      ).json();
      await unvoteApp.inject({
        method: 'POST',
        url: '/api/clubs/join',
        headers: bob.headers,
        payload: { invite_code: club.invite_code }
      });

      const otherClub = (
        await unvoteApp.inject({ method: 'POST', url: '/api/clubs', headers: eve.headers, payload: { name: 'Other Club' } })
      ).json();
      const otherPoll = (
        await unvoteApp.inject({
          method: 'POST',
          url: `/api/clubs/${otherClub.id}/polls`,
          headers: eve.headers,
          payload: { title: 'Other Poll', options: [{ title: 'Other Book' }] }
        })
      ).json();

      const poll = (
        await unvoteApp.inject({
          method: 'POST',
          url: `/api/clubs/${club.id}/polls`,
          headers: alice.headers,
          payload: {
            title: 'December Pick',
            options: [
              { title: 'The Overstory', author: 'Richard Powers' },
              { title: 'Piranesi', author: 'Susanna Clarke' }
            ]
          }
        })
      ).json();
      const [optA, optB] = poll.options;

      aliceSse = await openSseClient(baseUrl, club.id, alice.token);
      await waitFor(() => aliceSse.events.find((e) => e.event === 'ready'), 5000, 'unvote SSE ready');

      const pollEvents = () => aliceSse.events.filter((e) => e.event === 'poll_updated');
      let progressStep = 1;
      const flushSseBarrier = async (label) => {
        const targetPct = progressStep++;
        const res = await unvoteApp.inject({
          method: 'PUT',
          url: `/api/clubs/${club.id}/progress`,
          headers: alice.headers,
          payload: { progress_pct: targetPct }
        });
        assert.equal(res.statusCode, 200);
        await waitFor(
          () => aliceSse.events.find((e) => e.event === 'member_updated' && e.data.progress_pct === targetPct),
          5000,
          label
        );
      };

      // 1. Bob votes option A -> vote_count increments, my_vote_option_id === optA.id
      const voteA = await unvoteApp.inject({
        method: 'POST',
        url: `/api/clubs/${club.id}/polls/${poll.id}/vote`,
        headers: bob.headers,
        payload: { option_id: optA.id }
      });
      assert.equal(voteA.statusCode, 200);
      assert.equal(voteA.json().my_vote_option_id, optA.id);
      assert.equal(voteA.json().options.some((o) => o.voted_by_me), true);
      assert.equal(totalVotes(voteA.json()), 1);
      assert.equal(voteA.json().options.find((o) => o.id === optA.id).vote_count, 1);
      assert.equal(voteA.json().options.find((o) => o.id === optB.id).vote_count, 0);
      const evtAfterA = await waitFor(() => pollEvents()[0], 5000, 'poll_updated after vote A');
      assert.equal(evtAfterA.data.type, 'poll_updated');
      assert.equal(evtAfterA.data.club_id, club.id);
      assert.equal(evtAfterA.data.poll_id, poll.id);
      assert.deepEqual(evtAfterA.data.options[0].voter_ids, [bob.profile.id]);
      assert.equal(evtAfterA.data.options[0].voted_by_me, false);
      assert.equal(totalVotes(evtAfterA.data), 1);
      assert.equal(evtAfterA.data.my_vote_option_id, null);

      // Alice also votes option A so we verify Bob's unvotes never disturb another member's vote
      const aliceVoteA = await unvoteApp.inject({
        method: 'POST',
        url: `/api/clubs/${club.id}/polls/${poll.id}/vote`,
        headers: alice.headers,
        payload: { option_id: optA.id }
      });
      assert.equal(aliceVoteA.statusCode, 200);
      assert.equal(aliceVoteA.json().options.some((o) => o.voted_by_me), true);
      assert.equal(totalVotes(aliceVoteA.json()), 2);
      await waitFor(() => pollEvents()[1], 5000, 'poll_updated after Alice vote A');

      // 2. Bob switches vote to option B -> A decrements, B increments, my_vote_option_id === optB.id
      const switchB = await unvoteApp.inject({
        method: 'POST',
        url: `/api/clubs/${club.id}/polls/${poll.id}/vote`,
        headers: bob.headers,
        payload: { option_id: optB.id }
      });
      assert.equal(switchB.statusCode, 200);
      assert.equal(switchB.json().my_vote_option_id, optB.id);
      assert.equal(switchB.json().options.some((o) => o.voted_by_me), true);
      assert.equal(totalVotes(switchB.json()), 2);
      assert.equal(switchB.json().options.find((o) => o.id === optA.id).vote_count, 1);
      assert.equal(switchB.json().options.find((o) => o.id === optB.id).vote_count, 1);
      const evtAfterSwitch = await waitFor(() => pollEvents()[2], 5000, 'poll_updated after switch B');
      assert.equal(evtAfterSwitch.data.options.find((o) => o.id === optA.id).vote_count, 1);
      assert.equal(evtAfterSwitch.data.options.find((o) => o.id === optB.id).vote_count, 1);

      // 3. POSTing option B again -> toggles vote OFF (unvote!), B decrements to 0, total drops, SSE delivered
      const toggleOff = await unvoteApp.inject({
        method: 'POST',
        url: `/api/clubs/${club.id}/polls/${poll.id}/vote`,
        headers: bob.headers,
        payload: { option_id: optB.id }
      });
      assert.equal(toggleOff.statusCode, 200);
      assert.equal(toggleOff.json().my_vote_option_id, null);
      assert.equal(toggleOff.json().options.some((o) => o.voted_by_me), false);
      assert.equal(totalVotes(toggleOff.json()), 1);
      assert.equal(toggleOff.json().options.find((o) => o.id === optA.id).vote_count, 1);
      assert.equal(toggleOff.json().options.find((o) => o.id === optB.id).vote_count, 0);
      const evtAfterToggle = await waitFor(() => pollEvents()[3], 5000, 'poll_updated after toggle off');
      assert.equal(totalVotes(evtAfterToggle.data), 1);
      assert.equal(evtAfterToggle.data.my_vote_option_id, null);
      assert.equal(evtAfterToggle.data.options.find((o) => o.id === optB.id).vote_count, 0);

      // Verify GET /polls agrees for both Bob (unvoted) and Alice (still voted on optA)
      const bobPolls = (await unvoteApp.inject({ method: 'GET', url: `/api/clubs/${club.id}/polls`, headers: bob.headers })).json();
      assert.equal(bobPolls.find((p) => p.id === poll.id).my_vote_option_id, null);
      const alicePolls = (await unvoteApp.inject({ method: 'GET', url: `/api/clubs/${club.id}/polls`, headers: alice.headers })).json();
      assert.equal(alicePolls.find((p) => p.id === poll.id).my_vote_option_id, optA.id);

      // 4. Vote again and unvote via POST { option_id: null }, { option_id: '' }, and whitespace-only string
      for (const [label, clearPayload] of [
        ['null', { option_id: null }],
        ['empty string', { option_id: '' }],
        ['whitespace string', { optionId: '   \t  ' }]
      ]) {
        const beforeVoteCount = pollEvents().length;
        const reVote = await unvoteApp.inject({
          method: 'POST',
          url: `/api/clubs/${club.id}/polls/${poll.id}/vote`,
          headers: bob.headers,
          payload: { optionId: optB.id }
        });
        assert.equal(reVote.statusCode, 200);
        assert.equal(reVote.json().options.some((o) => o.voted_by_me), true);
        assert.equal(reVote.json().my_vote_option_id, optB.id);
        assert.equal(totalVotes(reVote.json()), 2);
        await waitFor(() => pollEvents()[beforeVoteCount], 5000, `poll_updated before ${label} clear`);

        const cleared = await unvoteApp.inject({
          method: 'POST',
          url: `/api/clubs/${club.id}/polls/${poll.id}/vote`,
          headers: bob.headers,
          payload: clearPayload
        });
        assert.equal(cleared.statusCode, 200, `POST ${label} unvote status`);
        assert.equal(cleared.json().my_vote_option_id, null);
        assert.equal(cleared.json().options.some((o) => o.voted_by_me), false);
        assert.equal(totalVotes(cleared.json()), 1);
        assert.equal(cleared.json().options.find((o) => o.id === optB.id).vote_count, 0);
        const clearEvt = await waitFor(() => pollEvents()[beforeVoteCount + 1], 5000, `poll_updated after ${label} clear`);
        assert.equal(totalVotes(clearEvt.data), 1);
        assert.equal(clearEvt.data.options.find((o) => o.id === optB.id).vote_count, 0);
      }

      // No-op POST unvote when already unvoted returns 200 without updating updated_at or emitting spurious SSE
      db.prepare("UPDATE club_polls SET updated_at = '2025-01-01 00:00:00' WHERE id = ?").run(poll.id);
      const countBeforeNoopPost = pollEvents().length;
      for (const noopPayload of [{ option_id: null }, { optionId: null }, { option_id: '' }, { option_id: '   ' }]) {
        const noop = await unvoteApp.inject({
          method: 'POST',
          url: `/api/clubs/${club.id}/polls/${poll.id}/vote`,
          headers: bob.headers,
          payload: noopPayload
        });
        assert.equal(noop.statusCode, 200);
        assert.equal(noop.json().my_vote_option_id, null);
        assert.equal(noop.json().options.some((o) => o.voted_by_me), false);
        assert.equal(totalVotes(noop.json()), 1);
      }
      assert.equal(db.prepare('SELECT updated_at FROM club_polls WHERE id = ?').get(poll.id).updated_at, '2025-01-01 00:00:00');
      await flushSseBarrier('barrier after noop POST unvotes');
      assert.equal(pollEvents().length, countBeforeNoopPost, 'no-op POST unvotes must not emit spurious SSE events');

      // Missing option_id key and invalid non-text types still return 400
      for (const badPayload of [{}, { other: optB.id }, { option_id: [] }, { option_id: {} }, { option_id: true }, { option_id: '\x00' }]) {
        const badRes = await unvoteApp.inject({
          method: 'POST',
          url: `/api/clubs/${club.id}/polls/${poll.id}/vote`,
          headers: bob.headers,
          payload: badPayload
        });
        assert.equal(badRes.statusCode, 400, `POST vote rejected ${JSON.stringify(badPayload)}`);
      }

      // 5. Vote again and unvote via DELETE /api/clubs/:id/polls/:pollId/vote
      const countBeforeDelFlow = pollEvents().length;
      const voteBeforeDel = await unvoteApp.inject({
        method: 'POST',
        url: `/api/clubs/${club.id}/polls/${poll.id}/vote`,
        headers: bob.headers,
        payload: { option_id: optB.id }
      });
      assert.equal(voteBeforeDel.statusCode, 200);
      assert.equal(voteBeforeDel.json().options.some((o) => o.voted_by_me), true);
      await waitFor(() => pollEvents()[countBeforeDelFlow], 5000, 'poll_updated before DELETE vote');

      const delRes = await unvoteApp.inject({
        method: 'DELETE',
        url: `/api/clubs/${club.id}/polls/${poll.id}/vote`,
        headers: bob.headers
      });
      assert.equal(delRes.statusCode, 200);
      assert.equal(delRes.json().my_vote_option_id, null);
      assert.equal(delRes.json().options.some((o) => o.voted_by_me), false);
      assert.equal(totalVotes(delRes.json()), 1);
      assert.equal(delRes.json().options.find((o) => o.id === optB.id).vote_count, 0);
      const delEvt = await waitFor(() => pollEvents()[countBeforeDelFlow + 1], 5000, 'poll_updated after DELETE vote');
      assert.equal(totalVotes(delEvt.data), 1);
      assert.equal(delEvt.data.my_vote_option_id, null);
      assert.equal(delEvt.data.options.find((o) => o.id === optB.id).vote_count, 0);

      // Idempotent DELETE when no existing vote returns 200 without updating updated_at or emitting SSE
      db.prepare("UPDATE club_polls SET updated_at = '2025-01-02 00:00:00' WHERE id = ?").run(poll.id);
      const countBeforeNoopDel = pollEvents().length;
      const delNoop = await unvoteApp.inject({
        method: 'DELETE',
        url: `/api/clubs/${club.id}/polls/${poll.id}/vote`,
        headers: bob.headers
      });
      assert.equal(delNoop.statusCode, 200);
      assert.deepEqual(delNoop.json(), delRes.json());
      assert.equal(delNoop.json().my_vote_option_id, null);
      assert.equal(delNoop.json().options.some((o) => o.voted_by_me), false);
      assert.equal(totalVotes(delNoop.json()), 1);
      assert.equal(db.prepare('SELECT updated_at FROM club_polls WHERE id = ?').get(poll.id).updated_at, '2025-01-02 00:00:00');
      await flushSseBarrier('barrier after noop DELETE vote');
      assert.equal(pollEvents().length, countBeforeNoopDel, 'idempotent DELETE must not emit spurious SSE events');

      // Auth, non-member, unknown poll, and cross-club checks for DELETE .../vote and POST { option_id: null }
      assert.equal(
        (await unvoteApp.inject({ method: 'DELETE', url: `/api/clubs/${club.id}/polls/${poll.id}/vote` })).statusCode,
        401
      );
      assert.equal(
        (await unvoteApp.inject({ method: 'DELETE', url: `/api/clubs/${club.id}/polls/${poll.id}/vote`, headers: eve.headers })).statusCode,
        404
      );
      assert.equal(
        (
          await unvoteApp.inject({
            method: 'POST',
            url: `/api/clubs/${club.id}/polls/${poll.id}/vote`,
            headers: eve.headers,
            payload: { option_id: null }
          })
        ).statusCode,
        404
      );
      assert.equal(
        (await unvoteApp.inject({ method: 'DELETE', url: `/api/clubs/${club.id}/polls/${otherPoll.id}/vote`, headers: bob.headers })).statusCode,
        404
      );
      assert.equal(
        (
          await unvoteApp.inject({
            method: 'POST',
            url: `/api/clubs/${club.id}/polls/${otherPoll.id}/vote`,
            headers: bob.headers,
            payload: { option_id: null }
          })
        ).statusCode,
        404
      );
      assert.equal(
        (await unvoteApp.inject({ method: 'DELETE', url: `/api/clubs/${club.id}/polls/poll-does-not-exist/vote`, headers: bob.headers })).statusCode,
        404
      );

      // 6a. Attempting to unvote on a promoted poll is rejected with 409
      assert.equal(
        (
          await unvoteApp.inject({
            method: 'POST',
            url: `/api/clubs/${club.id}/polls/${poll.id}/vote`,
            headers: bob.headers,
            payload: { option_id: optB.id }
          })
        ).statusCode,
        200
      );
      assert.equal(
        (
          await unvoteApp.inject({
            method: 'POST',
            url: `/api/clubs/${club.id}/polls/${poll.id}/promote`,
            headers: alice.headers,
            payload: {}
          })
        ).statusCode,
        200
      );
      for (const [label, req] of [
        ['promoted toggle POST', { method: 'POST', url: `/api/clubs/${club.id}/polls/${poll.id}/vote`, payload: { option_id: optB.id } }],
        ['promoted null POST', { method: 'POST', url: `/api/clubs/${club.id}/polls/${poll.id}/vote`, payload: { option_id: null } }],
        ['promoted empty POST', { method: 'POST', url: `/api/clubs/${club.id}/polls/${poll.id}/vote`, payload: { option_id: '' } }],
        ['promoted DELETE', { method: 'DELETE', url: `/api/clubs/${club.id}/polls/${poll.id}/vote` }]
      ]) {
        const res = await unvoteApp.inject({ ...req, headers: bob.headers });
        assert.equal(res.statusCode, 409, `${label} must return 409`);
      }
      const promotedPolls = (await unvoteApp.inject({ method: 'GET', url: `/api/clubs/${club.id}/polls`, headers: bob.headers })).json();
      assert.equal(totalVotes(promotedPolls.find((p) => p.id === poll.id)), 2);
      assert.equal(promotedPolls.find((p) => p.id === poll.id).my_vote_option_id, optB.id);

      // 6b. Attempting to unvote on a poll past closes_at is rejected with 409
      const closingPoll = (
        await unvoteApp.inject({
          method: 'POST',
          url: `/api/clubs/${club.id}/polls`,
          headers: alice.headers,
          payload: {
            title: 'Closing Poll',
            closes_at: '2099-01-01T00:00:00Z',
            options: [{ title: 'Solaris' }, { title: 'Dune' }]
          }
        })
      ).json();
      const [cOpt1, cOpt2] = closingPoll.options;
      assert.equal(closingPoll.closes_at, '2099-01-01T00:00:00.000Z');
      assert.equal(closingPoll.is_closed, false);
      const bobClosingVote = await unvoteApp.inject({
        method: 'POST',
        url: `/api/clubs/${club.id}/polls/${closingPoll.id}/vote`,
        headers: bob.headers,
        payload: { option_id: cOpt1.id }
      });
      assert.equal(bobClosingVote.statusCode, 200);
      assert.equal(bobClosingVote.json().options.some((o) => o.voted_by_me), true);

      // Simulate closes_at passing
      db.prepare("UPDATE club_polls SET closes_at = '2020-01-01T00:00:00Z' WHERE id = ?").run(closingPoll.id);

      for (const [label, req] of [
        ['expired toggle POST', { method: 'POST', url: `/api/clubs/${club.id}/polls/${closingPoll.id}/vote`, payload: { option_id: cOpt1.id } }],
        ['expired switch POST', { method: 'POST', url: `/api/clubs/${club.id}/polls/${closingPoll.id}/vote`, payload: { option_id: cOpt2.id } }],
        ['expired null POST', { method: 'POST', url: `/api/clubs/${club.id}/polls/${closingPoll.id}/vote`, payload: { option_id: null } }],
        ['expired empty POST', { method: 'POST', url: `/api/clubs/${club.id}/polls/${closingPoll.id}/vote`, payload: { option_id: '' } }],
        ['expired DELETE', { method: 'DELETE', url: `/api/clubs/${club.id}/polls/${closingPoll.id}/vote` }]
      ]) {
        const res = await unvoteApp.inject({ ...req, headers: bob.headers });
        assert.equal(res.statusCode, 409, `${label} must return 409`);
      }
      // Even a member without an existing vote gets 409 on expired poll unvote
      assert.equal(
        (
          await unvoteApp.inject({
            method: 'DELETE',
            url: `/api/clubs/${club.id}/polls/${closingPoll.id}/vote`,
            headers: alice.headers
          })
        ).statusCode,
        409
      );
      const afterExpired = (await unvoteApp.inject({ method: 'GET', url: `/api/clubs/${club.id}/polls`, headers: bob.headers })).json();
      assert.equal(afterExpired.find((p) => p.id === closingPoll.id).status, 'closed');
      assert.equal(afterExpired.find((p) => p.id === closingPoll.id).is_closed, true);
      assert.equal(totalVotes(afterExpired.find((p) => p.id === closingPoll.id)), 1);
      assert.equal(afterExpired.find((p) => p.id === closingPoll.id).my_vote_option_id, cOpt1.id);
    } finally {
      aliceSse?.close();
      await unvoteApp.close();
    }
  });
});

// ── 9. Club copies lending ──

describe('Club copies lending', () => {
  let app;

  before(async () => {
    app = await buildApp({
      logLevel: 'silent',
      distDir,
      auth: { username: 'folio', password: '' },
      clubsAuth: {
        clubSecret: 'copies-lending-secret-0123456789',
        rateLimits: { auth: { max: 100, windowMs: 60_000 }, join: { max: 100, windowMs: 60_000 } }
      }
    });
  });

  after(() => app.close());

  test('supports copy registration, member request/cancel, blocks hijacking, validates member borrower_id, and resets on return', async () => {
    const alice = await createLocalUser(app, 'Alice Owner');
    const bob = await createLocalUser(app, 'Bob Borrower');
    const charlie = await createLocalUser(app, 'Charlie Member');
    const eve = await createLocalUser(app, 'Eve NonMember');

    const club = (
      await app.inject({ method: 'POST', url: '/api/clubs', headers: alice.headers, payload: { name: 'Lending Club' } })
    ).json();
    for (const member of [bob, charlie]) {
      await app.inject({
        method: 'POST',
        url: '/api/clubs/join',
        headers: member.headers,
        payload: { invite_code: club.invite_code }
      });
    }

    const created = await app.inject({
      method: 'POST',
      url: `/api/clubs/${club.id}/copies`,
      headers: alice.headers,
      payload: {
        title: 'The Left Hand of Darkness',
        author: 'Ursula K. Le Guin',
        isbn: '9780441478125',
        format: 'hardcover',
        condition_note: 'First edition cloth'
      }
    });
    assert.equal(created.statusCode, 201);
    const copy = created.json();
    assert.equal(copy.status, 'available');
    assert.equal(copy.owner_id, alice.profile.id);
    assert.equal(copy.owner_name, alice.profile.display_name);
    assert.equal(copy.borrower_id, '');

    const listRes = await app.inject({ method: 'GET', url: `/api/clubs/${club.id}/copies`, headers: bob.headers });
    assert.equal(listRes.statusCode, 200);
    assert.equal(listRes.json().length, 1);

    // Bob requests the available copy
    const requested = await app.inject({
      method: 'PATCH',
      url: `/api/clubs/${club.id}/copies/${copy.id}`,
      headers: bob.headers,
      payload: { status: 'requested' }
    });
    assert.equal(requested.statusCode, 200);
    assert.equal(requested.json().status, 'requested');
    assert.equal(requested.json().borrower_id, bob.profile.id);
    assert.equal(requested.json().borrower_name, bob.profile.display_name);

    // Charlie (another member) cannot hijack Bob's request, cancel it, or edit Alice's copy
    for (const illegal of [
      { status: 'requested' },
      { status: 'available' },
      { title: 'Hijacked Title' },
      { status: 'lent', borrower_id: charlie.profile.id }
    ]) {
      const blocked = await app.inject({
        method: 'PATCH',
        url: `/api/clubs/${club.id}/copies/${copy.id}`,
        headers: charlie.headers,
        payload: illegal
      });
      assert.equal(blocked.statusCode, 403, `Charlie blocked for ${JSON.stringify(illegal)}`);
    }

    // Bob can cancel his own request, then request again
    const cancelled = await app.inject({
      method: 'PATCH',
      url: `/api/clubs/${club.id}/copies/${copy.id}`,
      headers: bob.headers,
      payload: { status: 'available' }
    });
    assert.equal(cancelled.statusCode, 200);
    assert.equal(cancelled.json().status, 'available');
    assert.equal(cancelled.json().borrower_id, '');

    const reRequested = await app.inject({
      method: 'PATCH',
      url: `/api/clubs/${club.id}/copies/${copy.id}`,
      headers: bob.headers,
      payload: { status: 'requested' }
    });
    assert.equal(reRequested.statusCode, 200);

    // Owner Alice cannot lend to non-member Eve (400)
    const lendOutsider = await app.inject({
      method: 'PATCH',
      url: `/api/clubs/${club.id}/copies/${copy.id}`,
      headers: alice.headers,
      payload: { status: 'lent', borrower_id: eve.profile.id }
    });
    assert.equal(lendOutsider.statusCode, 400);

    // Owner Alice lends to Bob
    const lent = await app.inject({
      method: 'PATCH',
      url: `/api/clubs/${club.id}/copies/${copy.id}`,
      headers: alice.headers,
      payload: { status: 'lent', borrower_id: bob.profile.id, due_date: '2026-12-01', notes: 'Handle with care' }
    });
    assert.equal(lent.statusCode, 200);
    assert.equal(lent.json().status, 'lent');
    assert.equal(lent.json().borrower_id, bob.profile.id);
    assert.equal(lent.json().due_date, '2026-12-01');

    // Owner Alice marks available -> clears borrower_id & due_date
    const returned = await app.inject({
      method: 'PATCH',
      url: `/api/clubs/${club.id}/copies/${copy.id}`,
      headers: alice.headers,
      payload: { status: 'available' }
    });
    assert.equal(returned.statusCode, 200);
    assert.equal(returned.json().status, 'available');
    assert.equal(returned.json().borrower_id, '');
    assert.equal(returned.json().due_date, '');
  });
});

// ── 10. FOLIO_MODE=clubs route gating & FOLIO_CLUBS_ENABLED=false ──

describe('FOLIO_MODE=clubs route gating and FOLIO_CLUBS_ENABLED=false', () => {
  test('mode: "clubs" exposes minimal health, serves /api/clubs/*, and returns 404 for all personal routes', async () => {
    const clubsApp = await buildApp({
      logLevel: 'silent',
      distDir,
      mode: 'clubs',
      clubsEnabled: true,
      // Even if a personal password is supplied, clubs mode does not block club clients with Basic Auth
      auth: { username: 'folio', password: 'ignored-in-clubs-mode' },
      clubsAuth: {
        appleClientIds: 'com.folio.ios',
        googleClientIds: '',
        clubSecret: 'clubs-only-mode-secret-0123456789'
      }
    });

    try {
      assert.equal(clubsApp.mode, 'clubs');
      assert.equal(clubsApp.clubsEnabled, true);

      const health = await clubsApp.inject({ method: 'GET', url: '/api/health' });
      assert.equal(health.statusCode, 200);
      assert.deepEqual(health.json(), {
        ok: true,
        mode: 'clubs',
        clubsEnabled: true,
        authProviders: { local: true, apple: true, google: false }
      });
      assert.equal('books' in health.json(), false);
      assert.equal('activeDirectories' in health.json(), false);
      assert.equal('smtpConfigured' in health.json(), false);

      // Club routes work cleanly
      const user = await createLocalUser(clubsApp, 'Hub Reader');
      const created = await clubsApp.inject({
        method: 'POST',
        url: '/api/clubs',
        headers: user.headers,
        payload: { name: 'Standalone Hub Club' }
      });
      assert.equal(created.statusCode, 201);

      // Personal library routes MUST all return 404
      const personalRoutes = [
        ['GET', '/api/books'],
        ['POST', '/api/books'],
        ['GET', '/api/shelves'],
        ['GET', '/api/directories'],
        ['GET', '/api/search?q=gatsby'],
        ['GET', '/api/tbr'],
        ['GET', '/api/queue'],
        ['POST', '/api/acquire'],
        ['GET', '/api/settings'],
        ['GET', '/opds'],
        ['GET', '/api/isbn/9780140449266'],
        ['GET', '/data/covers/any.jpg']
      ];
      for (const [method, url] of personalRoutes) {
        const res = await clubsApp.inject({ method, url, headers: user.headers });
        assert.equal(res.statusCode, 404, `mode=clubs ${method} ${url}: expected 404, got ${res.statusCode}`);
      }
    } finally {
      await clubsApp.close();
    }
  });

  test('rejects invalid mode and contradictory mode/clubsEnabled config with FOLIO_CONFIG', async () => {
    await assert.rejects(
      () => buildApp({ logLevel: 'silent', distDir, mode: 'bogus' }),
      (err) => err?.code === 'FOLIO_CONFIG'
    );
    await assert.rejects(
      () => buildApp({ logLevel: 'silent', distDir, mode: 'clubs', clubsEnabled: false }),
      (err) => err?.code === 'FOLIO_CONFIG'
    );
  });

  test('mode: "all" with clubsEnabled: false keeps /api/books open and returns 404 on /api/clubs/*', async () => {
    const personalOnly = await buildApp({
      logLevel: 'silent',
      distDir,
      mode: 'all',
      clubsEnabled: false,
      auth: { username: 'folio', password: '' }
    });

    try {
      assert.equal(personalOnly.mode, 'all');
      assert.equal(personalOnly.clubsEnabled, false);

      const health = await personalOnly.inject({ method: 'GET', url: '/api/health' });
      assert.equal(health.statusCode, 200);
      assert.equal(health.json().ok, true);
      assert.equal(health.json().mode, 'all');
      assert.equal(health.json().clubsEnabled, false);
      assert.equal(typeof health.json().books, 'number');
      assert.equal(typeof health.json().activeDirectories, 'number');
      assert.equal(typeof health.json().smtpConfigured, 'boolean');

      assert.equal((await personalOnly.inject({ method: 'GET', url: '/api/books' })).statusCode, 200);
      assert.equal((await personalOnly.inject({ method: 'GET', url: '/api/clubs/auth/providers' })).statusCode, 404);
      assert.equal(
        (
          await personalOnly.inject({
            method: 'POST',
            url: '/api/clubs/auth/local',
            payload: { display_name: 'Disabled' }
          })
        ).statusCode,
        404
      );
      assert.equal((await personalOnly.inject({ method: 'GET', url: '/api/clubs' })).statusCode, 404);
    } finally {
      await personalOnly.close();
    }
  });

  test('mode: "all" with clubsEnabled: true reports full health when auth is off and minimal { ok: true } when password-protected', async () => {
    const openAll = await buildApp({
      logLevel: 'silent',
      distDir,
      mode: 'all',
      clubsEnabled: true,
      auth: { username: 'folio', password: '' },
      clubsAuth: { appleClientIds: '', googleClientIds: '' }
    });
    try {
      const health = await openAll.inject({ method: 'GET', url: '/api/health' });
      assert.equal(health.statusCode, 200);
      const body = health.json();
      assert.equal(body.ok, true);
      assert.equal(body.mode, 'all');
      assert.equal(body.clubsEnabled, true);
      assert.deepEqual(body.authProviders, { local: true, apple: false, google: false });
      assert.equal(typeof body.books, 'number');
      assert.equal(typeof body.activeDirectories, 'number');
      assert.equal(typeof body.smtpConfigured, 'boolean');
    } finally {
      await openAll.close();
    }

    const lockedAll = await buildApp({
      logLevel: 'silent',
      distDir,
      mode: 'all',
      clubsEnabled: true,
      auth: { username: 'folio', password: 'personal-secret-password' }
    });
    try {
      const health = await lockedAll.inject({ method: 'GET', url: '/api/health' });
      assert.equal(health.statusCode, 200);
      assert.deepEqual(health.json(), { ok: true });
    } finally {
      await lockedAll.close();
    }
  });
});

// ── 11. Round 1 Security & Correctness Regression Guards ──

describe('Round 1 security and correctness regression guards', () => {
  test('S6: rejects short FOLIO_CLUB_SECRET with FOLIO_CONFIG and falls back on whitespace-only secret', async () => {
    await assert.rejects(
      () => buildApp({ logLevel: 'silent', distDir, clubsAuth: { clubSecret: 'too-short-secret' } }),
      (err) => err?.code === 'FOLIO_CONFIG'
    );
    await assert.rejects(
      () => buildApp({ logLevel: 'silent', distDir, clubsAuth: { clubSecret: '   short   ' } }),
      (err) => err?.code === 'FOLIO_CONFIG'
    );

    // Whitespace-only clubSecret safely falls back to internalSecret('club_session')
    const app = await buildApp({
      logLevel: 'silent',
      distDir,
      auth: { username: 'folio', password: '' },
      clubsAuth: { clubSecret: '     ' }
    });
    try {
      const user = await createLocalUser(app, 'Fallback Secret Reader');
      const me = await app.inject({ method: 'GET', url: '/api/clubs/profile', headers: user.headers });
      assert.equal(me.statusCode, 200);
      assert.equal(me.json().id, user.profile.id);
    } finally {
      await app.close();
    }
  });

  test('S2: FOLIO_CLUBS_LOCAL_AUTH=false disables local sign-ups, requires OIDC config, and write rate limits work', async () => {
    await assert.rejects(
      () =>
        buildApp({
          logLevel: 'silent',
          distDir,
          clubsAuth: { localAuthEnabled: false, appleClientIds: '', googleClientIds: '' }
        }),
      (err) => err?.code === 'FOLIO_CONFIG'
    );

    const oidcOnly = await buildApp({
      logLevel: 'silent',
      distDir,
      auth: { username: 'folio', password: '' },
      clubsAuth: {
        localAuthEnabled: false,
        appleClientIds: 'com.folio.ios',
        clubSecret: 'oidc-only-hub-secret-material-0123456789'
      }
    });
    try {
      const prov = await oidcOnly.inject({ method: 'GET', url: '/api/clubs/auth/providers' });
      assert.equal(prov.statusCode, 200);
      assert.deepEqual(prov.json(), { local: false, apple: true, google: false });

      const blocked = await oidcOnly.inject({
        method: 'POST',
        url: '/api/clubs/auth/local',
        payload: { display_name: 'Anonymous' }
      });
      assert.equal(blocked.statusCode, 403);
    } finally {
      await oidcOnly.close();
    }

    // Write rate limiting returns 429 + Retry-After
    const throttled = await buildApp({
      logLevel: 'silent',
      distDir,
      auth: { username: 'folio', password: '' },
      clubsAuth: {
        clubSecret: 'write-rate-limit-secret-material-0123456789',
        rateLimits: { write: { max: 2, windowMs: 60_000 } }
      }
    });
    try {
      const u = await createLocalUser(throttled, 'Throttled Writer');
      const r1 = await throttled.inject({ method: 'POST', url: '/api/clubs', headers: u.headers, payload: { name: 'C1' } });
      const r2 = await throttled.inject({ method: 'POST', url: '/api/clubs', headers: u.headers, payload: { name: 'C2' } });
      const r3 = await throttled.inject({ method: 'POST', url: '/api/clubs', headers: u.headers, payload: { name: 'C3' } });
      assert.equal(r1.statusCode, 201);
      assert.equal(r2.statusCode, 201);
      assert.equal(r3.statusCode, 429);
      assert.ok(Number(r3.headers['retry-after']) >= 1);
    } finally {
      await throttled.close();
    }
  });

  test('S3, N1, S7, S8: OIDC strict JWT parsing, replay & trailing-bit protection, Android/iOS azp, and JWKS failure/empty resilience', async () => {
    const rsa1 = makeRsaKey('r1-rsa-1');
    const rsa2 = makeRsaKey('r1-rsa-2');
    const ec1 = makeEcKey('r1-ec-1');
    let jwksMode = 'normal'; // 'normal' | 'error' | 'empty' | 'rotated'
    const jwks = await mockUpstream((_req, res) => {
      if (jwksMode === 'error') {
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end('{"error":"unavailable"}');
        return;
      }
      if (jwksMode === 'empty') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ keys: [] }));
        return;
      }
      const keys = jwksMode === 'rotated' ? [rsa1.jwk, rsa2.jwk, ec1.jwk] : [rsa1.jwk, ec1.jwk];
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ keys }));
    });

    const app = await buildApp({
      logLevel: 'silent',
      distDir,
      auth: { username: 'folio', password: '' },
      clubsAuth: {
        googleClientIds: 'web-client.apps.googleusercontent.com',
        clubSecret: 'r1-oidc-strict-secret-material-0123456789',
        googleJwksUrl: `${jwks.origin}/certs`,
        allowPrivateJwks: true,
        jwksTtlMs: 60_000,
        jwksRefreshCooldownMs: 60_000,
        rateLimits: { auth: { max: 200, windowMs: 60_000 } }
      }
    });

    const mint = (claims = {}, { key = rsa1, alg = 'RS256', headerOverrides = {} } = {}) => {
      const now = nowSec();
      const header = { alg, typ: 'JWT', kid: key.kid, ...headerOverrides };
      const payload = {
        iss: 'https://accounts.google.com',
        aud: 'web-client.apps.googleusercontent.com',
        sub: 'google-r1-user',
        email: 'reader@example.com',
        email_verified: true,
        iat: now,
        exp: now + 600,
        ...claims
      };
      return signJwt({ header, payload, privateKey: key.privateKey, alg });
    };

    try {
      // S7: single-string aud with distinct Android/iOS azp MUST succeed (conceded Google OIDC behavior)
      const mobileGoogle = await app.inject({
        method: 'POST',
        url: '/api/clubs/auth/google',
        payload: {
          id_token: mint({
            sub: 'google-android-user',
            azp: 'android-client.apps.googleusercontent.com',
            jti: 'tok-android-1'
          })
        }
      });
      assert.equal(mobileGoogle.statusCode, 200);

      // S7: reject crit header, non-JWT typ, missing iat, non-string azp, and wrong ES256 signature length
      const badJwtCases = [
        ['crit header', mint({ jti: 'bad-crit' }, { headerOverrides: { crit: ['exp'] } })],
        ['non-JWT typ', mint({ jti: 'bad-typ' }, { headerOverrides: { typ: 'at+jwt' } })],
        ['missing iat', mint({ iat: undefined, jti: 'bad-iat' })],
        ['non-string azp', mint({ azp: 12345, jti: 'bad-azp' })]
      ];
      for (const [label, tok] of badJwtCases) {
        const res = await app.inject({ method: 'POST', url: '/api/clubs/auth/google', payload: { id_token: tok } });
        assert.equal(res.statusCode, 401, `${label} must be rejected with 401`);
      }

      // ES256 non-64-byte signature rejected
      const ecTok = mint({ jti: 'bad-ec-len' }, { key: ec1, alg: 'ES256' });
      const [eh, ep] = ecTok.split('.');
      const shortSig = Buffer.alloc(63, 1).toString('base64url');
      assert.equal(
        (await app.inject({ method: 'POST', url: '/api/clubs/auth/google', payload: { id_token: `${eh}.${ep}.${shortSig}` } }))
          .statusCode,
        401
      );

      // N1 + S3: non-canonical base64url trailing bits rejected, and exact replay rejected
      const replayTok = mint({ sub: 'google-replay-user', jti: 'replay-once-1' });
      const [rh, rp, rs] = replayTok.split('.');
      // 256-byte RSA signature has 4 unused trailing bits in its final base64url char
      const b64Alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
      const lastIdx = b64Alphabet.indexOf(rs[rs.length - 1]);
      const nonCanonicalSig = rs.slice(0, -1) + b64Alphabet[lastIdx ^ 1];
      assert.notEqual(nonCanonicalSig, rs);
      const nonCanonicalRes = await app.inject({
        method: 'POST',
        url: '/api/clubs/auth/google',
        payload: { id_token: `${rh}.${rp}.${nonCanonicalSig}` }
      });
      assert.equal(nonCanonicalRes.statusCode, 401, 'non-canonical base64url trailing bits must be rejected');

      // First use of valid token succeeds; replay of same token fails with 401
      const firstUse = await app.inject({
        method: 'POST',
        url: '/api/clubs/auth/google',
        payload: { id_token: replayTok }
      });
      assert.equal(firstUse.statusCode, 200);
      const secondUse = await app.inject({
        method: 'POST',
        url: '/api/clubs/auth/google',
        payload: { id_token: replayTok }
      });
      assert.equal(secondUse.statusCode, 401, 'replayed OIDC ID token must be rejected');

      // S8: failed unknown-kid forced refresh returns 503 and does NOT poison the 60s rotation cooldown,
      // and an empty JWKS response does NOT wipe previously cached valid keys.
      jwksMode = 'empty';
      const emptyKidAttempt = await app.inject({
        method: 'POST',
        url: '/api/clubs/auth/google',
        payload: { id_token: mint({ sub: 'rot-user', jti: 'rot-empty' }, { key: rsa2 }) }
      });
      assert.equal(emptyKidAttempt.statusCode, 503);

      // Existing cached key rsa1 MUST still work even after upstream returned { keys: [] }
      const stillValidWithOldKey = await app.inject({
        method: 'POST',
        url: '/api/clubs/auth/google',
        payload: { id_token: mint({ sub: 'rot-user', jti: 'still-rsa1' }, { key: rsa1 }) }
      });
      assert.equal(stillValidWithOldKey.statusCode, 200);

      // Verify a transient 503 on forced refresh uses error backoff (25ms) instead of the 60s success cooldown
      const appFastBackoff = await buildApp({
        logLevel: 'silent',
        distDir,
        auth: { username: 'folio', password: '' },
        clubsAuth: {
          googleClientIds: 'web-client.apps.googleusercontent.com',
          clubSecret: 'r1-jwks-backoff-secret-material-0123456789',
          googleJwksUrl: `${jwks.origin}/certs`,
          allowPrivateJwks: true,
          jwksTtlMs: 60_000,
          jwksRefreshCooldownMs: 60_000,
          jwksErrorBackoffMs: 25,
          rateLimits: { auth: { max: 200, windowMs: 60_000 } }
        }
      });
      try {
        jwksMode = 'normal';
        assert.equal(
          (
            await appFastBackoff.inject({
              method: 'POST',
              url: '/api/clubs/auth/google',
              payload: { id_token: mint({ sub: 'rot-user', jti: 'prime-cache' }, { key: rsa1 }) }
            })
          ).statusCode,
          200
        );
        jwksMode = 'error';
        assert.equal(
          (
            await appFastBackoff.inject({
              method: 'POST',
              url: '/api/clubs/auth/google',
              payload: { id_token: mint({ sub: 'rot-user', jti: 'rot-503' }, { key: rsa2 }) }
            })
          ).statusCode,
          503
        );
        await new Promise((r) => setTimeout(r, 35));
        jwksMode = 'rotated';
        assert.equal(
          (
            await appFastBackoff.inject({
              method: 'POST',
              url: '/api/clubs/auth/google',
              payload: { id_token: mint({ sub: 'rot-user', jti: 'rot-ok' }, { key: rsa2 }) }
            })
          ).statusCode,
          200
        );
      } finally {
        await appFastBackoff.close();
      }
    } finally {
      await app.close();
      await jwks.close();
    }
  });

  test('S4, S5, B7: per-session logout revokes only that session & closes its SSE stream; Fetch Metadata blocks cross-site/same-site SSE; Basic Auth Set-Cookie preserved', async () => {
    const app = await buildApp({
      logLevel: 'silent',
      distDir,
      allowedOrigins: parseAllowedOrigins('https://trusted.example'),
      auth: { username: 'folio', password: '' },
      clubsAuth: {
        clubSecret: 'r1-session-sse-secret-material-0123456789',
        rateLimits: { auth: { max: 100, windowMs: 60_000 }, write: { max: 200, windowMs: 60_000 } }
      }
    });

    let streamA;
    let streamB;
    try {
      const baseUrl = await app.listen({ port: 0, host: '127.0.0.1' });

      // Create user + second independent session for same profile via DB/clubsAuth? Issue via second OIDC or createLocalUser + club_sessions
      const user = await createLocalUser(app, 'Multi-Device Reader');
      const club = (
        await app.inject({ method: 'POST', url: '/api/clubs', headers: user.headers, payload: { name: 'Session Club' } })
      ).json();

      // Create a second session for the same profile using another login? Use Apple OIDC or test two sessions directly:
      // Actually we can verify Session A revocation + SSE teardown directly, and verify a second profile's session B stays alive!
      // Even better: also create a second session for the SAME profile by calling createClubsAuth? No, test with Google/Apple or sign in twice with same OIDC!
      const bob = await createLocalUser(app, 'Second Member');
      await app.inject({ method: 'POST', url: '/api/clubs/join', headers: bob.headers, payload: { invite_code: club.invite_code } });

      // S5: Fetch Metadata rejections BEFORE membership check (uniform 403 for member & non-member alike)
      const eve = await createLocalUser(app, 'Outside Eve');
      for (const [label, extraHeaders] of [
        ['navigate mode', { 'sec-fetch-mode': 'navigate', 'sec-fetch-site': 'same-origin' }],
        ['document dest', { 'sec-fetch-dest': 'document', 'sec-fetch-site': 'same-origin' }],
        ['same-site different origin', { 'sec-fetch-site': 'same-site', origin: 'http://127.0.0.1:8083' }],
        ['cross-site untrusted origin', { 'sec-fetch-site': 'cross-site', origin: 'https://evil.example' }]
      ]) {
        const memberRes = await app.inject({
          method: 'GET',
          url: `/api/clubs/${club.id}/events`,
          headers: { cookie: user.cookie, ...extraHeaders }
        });
        const eveRes = await app.inject({
          method: 'GET',
          url: `/api/clubs/${club.id}/events`,
          headers: { cookie: eve.cookie, ...extraHeaders }
        });
        assert.equal(memberRes.statusCode, 403, `member ${label} must be 403`);
        assert.equal(eveRes.statusCode, 403, `non-member ${label} must also be 403 (zero XS-Leak)`);
      }

      // Open SSE streams for user (session A) and bob
      let streamAClosed = false;
      streamA = await openSseClient(baseUrl, club.id, user.token);
      await waitFor(() => streamA.events.find((e) => e.event === 'ready'), 5000, 'streamA ready');
      // Track server-initiated close by opening a raw probe stream
      const probeDone = new Promise((resolve) => {
        const req = http.get(
          new URL(`/api/clubs/${club.id}/events`, baseUrl),
          { agent: false, headers: { Authorization: `Bearer ${user.token}`, 'Sec-Fetch-Site': 'same-origin' } },
          (res) => {
            res.resume();
            res.on('end', () => {
              streamAClosed = true;
              resolve(true);
            });
            res.on('close', () => {
              streamAClosed = true;
              resolve(true);
            });
          }
        );
        req.on('error', () => {
          streamAClosed = true;
          resolve(true);
        });
      });

      streamB = await openSseClient(baseUrl, club.id, bob.token);
      await waitFor(() => streamB.events.find((e) => e.event === 'ready'), 5000, 'streamB ready');

      // Logout revokes user's session token server-side AND closes their active SSE streams
      const logoutRes = await app.inject({
        method: 'POST',
        url: '/api/clubs/auth/logout',
        headers: user.headers
      });
      assert.equal(logoutRes.statusCode, 200);

      // Revoked Bearer token and cookie now fail with 401
      assert.equal((await app.inject({ method: 'GET', url: '/api/clubs/profile', headers: user.headers })).statusCode, 401);
      assert.equal(
        (await app.inject({ method: 'GET', url: '/api/clubs/profile', headers: { cookie: user.cookie } })).statusCode,
        401
      );

      // Server closed user's open SSE stream promptly on logout
      await Promise.race([
        probeDone,
        new Promise((_, reject) => setTimeout(() => reject(new Error('SSE stream not closed on logout')), 3000))
      ]);
      assert.equal(streamAClosed, true);

      // Bob's session and SSE stream remain completely unaffected
      assert.equal((await app.inject({ method: 'GET', url: '/api/clubs/profile', headers: bob.headers })).statusCode, 200);
    } finally {
      streamA?.close();
      streamB?.close();
      await app.close();
    }

    // S4 multi-device: verify logging out Session 1 of the SAME OIDC profile leaves Session 2 active
    const rsa = makeRsaKey('multi-dev-rsa');
    const jwks = await mockUpstream((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ keys: [rsa.jwk] }));
    });
    const multiApp = await buildApp({
      logLevel: 'silent',
      distDir,
      auth: { username: 'folio', password: '' },
      clubsAuth: {
        appleClientIds: 'com.folio.ios',
        appleJwksUrl: `${jwks.origin}/keys`,
        allowPrivateJwks: true,
        clubSecret: 'r1-multi-device-secret-material-0123456789'
      }
    });
    try {
      const mkApple = (jti) =>
        signJwt({
          header: { alg: 'RS256', typ: 'JWT', kid: rsa.kid },
          payload: {
            iss: 'https://appleid.apple.com',
            aud: 'com.folio.ios',
            sub: 'apple-multi-device-sub',
            iat: nowSec(),
            exp: nowSec() + 600,
            jti
          },
          privateKey: rsa.privateKey
        });
      const dev1 = (
        await multiApp.inject({ method: 'POST', url: '/api/clubs/auth/apple', payload: { id_token: mkApple('dev-1') } })
      ).json();
      const dev2 = (
        await multiApp.inject({ method: 'POST', url: '/api/clubs/auth/apple', payload: { id_token: mkApple('dev-2') } })
      ).json();
      assert.equal(dev1.profile.id, dev2.profile.id);
      assert.notEqual(dev1.token, dev2.token);

      await multiApp.inject({ method: 'POST', url: '/api/clubs/auth/logout', headers: bearer(dev1.token) });
      assert.equal((await multiApp.inject({ method: 'GET', url: '/api/clubs/profile', headers: bearer(dev1.token) })).statusCode, 401);
      assert.equal((await multiApp.inject({ method: 'GET', url: '/api/clubs/profile', headers: bearer(dev2.token) })).statusCode, 200);
    } finally {
      await multiApp.close();
      await jwks.close();
    }

    // B7 + B11: FOLIO_MODE=all + FOLIO_PASSWORD: Basic Auth Set-Cookie preserved on SSE hijack,
    // and OPTIONS /api/clubs/* returns 401 (not 404) when clubsEnabled: false
    const pwApp = await buildApp({
      logLevel: 'silent',
      distDir,
      mode: 'all',
      clubsEnabled: true,
      allowedOrigins: parseAllowedOrigins('https://trusted.example'),
      auth: { username: 'folio', password: 'strong-personal-password' },
      clubsAuth: { clubSecret: 'r1-password-all-mode-secret-material-012345' }
    });
    let pwSse;
    try {
      const baseUrl = await pwApp.listen({ port: 0, host: '127.0.0.1' });
      const basicHdr = `Basic ${Buffer.from('folio:strong-personal-password').toString('base64')}`;
      const signup = await pwApp.inject({
        method: 'POST',
        url: '/api/clubs/auth/local',
        headers: { authorization: basicHdr },
        payload: { display_name: 'Password Mode Reader' }
      });
      assert.equal(signup.statusCode, 200);
      const clubCookie = cookiePairOf(signup);
      const club = (
        await pwApp.inject({
          method: 'POST',
          url: '/api/clubs',
          headers: { authorization: basicHdr, cookie: clubCookie },
          payload: { name: 'Password Club' }
        })
      ).json();

      // Hit SSE with Basic Auth + club cookie -> reply.hijack() must still forward Set-Cookie: folio_session=...
      pwSse = await new Promise((resolve, reject) => {
        const req = http.get(
          new URL(`/api/clubs/${club.id}/events`, baseUrl),
          { agent: false, headers: { Authorization: basicHdr, Cookie: clubCookie } },
          (res) => {
            res.resume();
            resolve({ statusCode: res.statusCode, headers: res.headers, close: () => { req.destroy(); res.destroy(); } });
          }
        );
        req.on('error', reject);
      });
      assert.equal(pwSse.statusCode, 200);
      const setCookies = Array.isArray(pwSse.headers['set-cookie'])
        ? pwSse.headers['set-cookie'].join('\n')
        : String(pwSse.headers['set-cookie'] || '');
      assert.match(setCookies, /folio_session=/);
      assert.equal(pwSse.headers['content-security-policy'], "default-src 'none'; frame-ancestors 'none'");
    } finally {
      pwSse?.close();
      await pwApp.close();
    }

    // B11: OPTIONS /api/clubs/* with clubsEnabled: false must require Basic Auth (401, not 404)
    const disabledClubsPw = await buildApp({
      logLevel: 'silent',
      distDir,
      mode: 'all',
      clubsEnabled: false,
      allowedOrigins: parseAllowedOrigins('https://trusted.example'),
      auth: { username: 'folio', password: 'strong-personal-password' }
    });
    try {
      const preflight = await disabledClubsPw.inject({
        method: 'OPTIONS',
        url: '/api/clubs/join',
        headers: { origin: 'https://trusted.example' }
      });
      assert.equal(preflight.statusCode, 401);
    } finally {
      await disabledClubsPw.close();
    }
  });

  test('B1, B9, B12: SSE backpressure evicts stalled clients, caps 10 streams/profile cleanly, and no-op PATCH emits zero events', async () => {
    const app = await buildApp({
      logLevel: 'silent',
      distDir,
      auth: { username: 'folio', password: '' },
      clubsAuth: {
        clubSecret: 'r1-sse-backpressure-secret-material-012345',
        rateLimits: { auth: { max: 100, windowMs: 60_000 }, write: { max: 2000, windowMs: 60_000 } }
      }
    });

    const openClients = [];
    let stalledSocket;
    try {
      const baseUrl = await app.listen({ port: 0, host: '127.0.0.1' });
      const alice = await createLocalUser(app, 'SSE Cap Alice');
      const club = (
        await app.inject({ method: 'POST', url: '/api/clubs', headers: alice.headers, payload: { name: 'SSE Limits Club' } })
      ).json();
      const thread = (
        await app.inject({ method: 'POST', url: `/api/clubs/${club.id}/threads`, headers: alice.headers, payload: { title: 'Flood' } })
      ).json();

      // B9: No-op PATCH /api/clubs/:id {} and PATCH copy {} must NOT emit spurious SSE events
      const copy = (
        await app.inject({ method: 'POST', url: `/api/clubs/${club.id}/copies`, headers: alice.headers, payload: { title: 'Dune' } })
      ).json();
      const watcher = await openSseClient(baseUrl, club.id, alice.token);
      openClients.push(watcher);
      await waitFor(() => watcher.events.find((e) => e.event === 'ready'), 5000, 'watcher ready');

      assert.equal(
        (await app.inject({ method: 'PATCH', url: `/api/clubs/${club.id}`, headers: alice.headers, payload: {} })).statusCode,
        200
      );
      assert.equal(
        (await app.inject({ method: 'PATCH', url: `/api/clubs/${club.id}/copies/${copy.id}`, headers: alice.headers, payload: {} }))
          .statusCode,
        200
      );
      // Follow with a real progress update as a causal barrier
      await app.inject({ method: 'PUT', url: `/api/clubs/${club.id}/progress`, headers: alice.headers, payload: { progress_pct: 5 } });
      await waitFor(() => watcher.events.find((e) => e.event === 'member_updated'), 5000, 'barrier member_updated');
      assert.equal(watcher.events.filter((e) => e.event === 'club_updated').length, 0);
      assert.equal(watcher.events.filter((e) => e.event === 'copy_updated').length, 0);

      // B12: Per-profile cap (10 streams): watcher is #1; open 9 more -> 11th gets 429; closing one lets new one succeed
      for (let i = 0; i < 9; i++) {
        const c = await openSseClient(baseUrl, club.id, alice.token);
        openClients.push(c);
        await waitFor(() => c.events.find((e) => e.event === 'ready'), 5000, `cap client ${i}`);
      }
      const eleventh = await app.inject({ method: 'GET', url: `/api/clubs/${club.id}/events`, headers: alice.headers });
      assert.equal(eleventh.statusCode, 429);
      assert.ok(Number(eleventh.headers['retry-after']) >= 1);

      // Close all 10 cleanly
      while (openClients.length) openClients.pop().close();
      await waitFor(
        async () => {
          const probe = await openSseClient(baseUrl, club.id, alice.token).catch(() => null);
          if (probe) {
            probe.close();
            return true;
          }
          return false;
        },
        3000,
        'SSE slot freed after close'
      );

      // B1: Stalled TCP reader is evicted cleanly before unbounded buffering
      const parsed = new URL(baseUrl);
      let serverClosedStalled = false;
      const incomingSockets = [];
      const captureServerSocket = (sock) => {
        incomingSockets.push(sock);
      };
      app.server.on('connection', captureServerSocket);
      stalledSocket = net.createConnection({ host: parsed.hostname, port: Number(parsed.port) });
      await new Promise((resolve, reject) => {
        stalledSocket.once('connect', resolve);
        stalledSocket.once('error', reject);
      });
      stalledSocket.write(
        `GET /api/clubs/${club.id}/events HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${alice.token}\r\nAccept: text/event-stream\r\n\r\n`
      );
      // Read initial response headers + ready event, then simulate kernel TCP backpressure
      // deterministically across OSes (Linux loopback autotunes multi-MB kernel buffers).
      await new Promise((resolve) => stalledSocket.once('data', resolve));
      app.server.off('connection', captureServerSocket);
      const stalledServerSocket = incomingSockets.find((s) => s.remotePort === stalledSocket.localPort);
      assert.ok(stalledServerSocket, 'expected server-side socket for stalled SSE client');
      stalledSocket.pause();
      stalledServerSocket.cork();
      stalledSocket.on('close', () => {
        serverClosedStalled = true;
      });
      stalledSocket.on('end', () => {
        serverClosedStalled = true;
      });
      stalledSocket.on('error', () => {
        serverClosedStalled = true;
      });

      const bigBody = 'S'.repeat(3900);
      for (let i = 0; i < 200; i++) {
        const res = await app.inject({
          method: 'POST',
          url: `/api/clubs/${club.id}/threads/${thread.id}/messages`,
          headers: alice.headers,
          payload: { body: bigBody }
        });
        assert.equal(res.statusCode, 201);
        if (serverClosedStalled) break;
      }
      stalledSocket.resume();
      await waitFor(() => serverClosedStalled, 3000, 'stalled SSE client evicted on backpressure');
    } finally {
      stalledSocket?.destroy();
      while (openClients.length) openClients.pop().close();
      await app.close();
    }
  });

  test('B2, B3, B4, B6, B10, B12: membership departure cleanup, copy state machine, strict numeric/date parsing, closes_at enforcement, invite index & cascade delete', async () => {
    const app = await buildApp({
      logLevel: 'silent',
      distDir,
      auth: { username: 'folio', password: '' },
      clubsAuth: {
        clubSecret: 'r1-state-machine-secret-material-0123456789',
        rateLimits: { auth: { max: 100, windowMs: 60_000 }, join: { max: 100, windowMs: 60_000 }, write: { max: 500, windowMs: 60_000 } }
      }
    });

    try {
      const alice = await createLocalUser(app, 'Alice Owner');
      const bob = await createLocalUser(app, 'Bob Member');
      const charlie = await createLocalUser(app, 'Charlie Departing');

      const club = (
        await app.inject({ method: 'POST', url: '/api/clubs', headers: alice.headers, payload: { name: 'State Club' } })
      ).json();
      for (const m of [bob, charlie]) {
        assert.equal(
          (await app.inject({ method: 'POST', url: '/api/clubs/join', headers: m.headers, payload: { invite_code: club.invite_code } }))
            .statusCode,
          200
        );
      }

      // B10: invite code query plan uses UNIQUE index (no full-table SCAN) and wrong-length codes return 404
      const plan = db.prepare('EXPLAIN QUERY PLAN SELECT id FROM clubs WHERE invite_code = ?').all(club.invite_code);
      assert.match(JSON.stringify(plan), /USING.*INDEX/i);
      assert.equal(
        (await app.inject({ method: 'POST', url: '/api/clubs/join', headers: bob.headers, payload: { invite_code: 'SHORT' } }))
          .statusCode,
        404
      );

      // B4: cleanProgressPct and cleanLimit reject whitespace-only strings, arrays, booleans, and non-positive limits
      for (const badPct of ['   ', '', [], [42], true, -1, 101]) {
        assert.equal(
          (
            await app.inject({
              method: 'POST',
              url: `/api/clubs/${club.id}/threads`,
              headers: alice.headers,
              payload: { title: 'Bad Pct', min_progress_pct: badPct }
            })
          ).statusCode,
          400,
          `thread rejected min_progress_pct=${JSON.stringify(badPct)}`
        );
        assert.equal(
          (
            await app.inject({
              method: 'PUT',
              url: `/api/clubs/${club.id}/progress`,
              headers: alice.headers,
              payload: { progress_pct: badPct }
            })
          ).statusCode,
          400,
          `progress rejected progress_pct=${JSON.stringify(badPct)}`
        );
      }
      const validThread = (
        await app.inject({
          method: 'POST',
          url: `/api/clubs/${club.id}/threads`,
          headers: alice.headers,
          payload: { title: 'Good Thread', min_progress_pct: 10 }
        })
      ).json();
      for (const badLimit of ['%20', '0', '-5', 'abc']) {
        assert.equal(
          (
            await app.inject({
              method: 'GET',
              url: `/api/clubs/${club.id}/threads/${validThread.id}/messages?limit=${badLimit}`,
              headers: alice.headers
            })
          ).statusCode,
          400,
          `messages rejected limit=${badLimit}`
        );
      }

      // B6: closes_at validation & enforcement (409 after closes_at on options/vote, promote still allowed)
      for (const badCloses of ['not-a-date', '2026-12-01', '2026-12-01T10:00:00', '2026-02-31T10:00:00Z']) {
        assert.equal(
          (
            await app.inject({
              method: 'POST',
              url: `/api/clubs/${club.id}/polls`,
              headers: alice.headers,
              payload: { title: 'Bad Close', closes_at: badCloses }
            })
          ).statusCode,
          400,
          `poll rejected closes_at=${badCloses}`
        );
      }
      const expiredPoll = (
        await app.inject({
          method: 'POST',
          url: `/api/clubs/${club.id}/polls`,
          headers: alice.headers,
          payload: {
            title: 'Already Closed Poll',
            closes_at: '2020-01-01T00:00:00Z',
            options: [{ title: 'Jane Eyre' }]
          }
        })
      ).json();
      assert.equal(
        (
          await app.inject({
            method: 'POST',
            url: `/api/clubs/${club.id}/polls/${expiredPoll.id}/options`,
            headers: bob.headers,
            payload: { title: 'Late Nomination' }
          })
        ).statusCode,
        409
      );
      assert.equal(
        (
          await app.inject({
            method: 'POST',
            url: `/api/clubs/${club.id}/polls/${expiredPoll.id}/vote`,
            headers: bob.headers,
            payload: { option_id: expiredPoll.options[0].id }
          })
        ).statusCode,
        409
      );
      // Promoting a closed poll MUST still work for club owner
      assert.equal(
        (
          await app.inject({
            method: 'POST',
            url: `/api/clubs/${club.id}/polls/${expiredPoll.id}/promote`,
            headers: alice.headers,
            payload: {}
          })
        ).statusCode,
        200
      );

      // B3 + B6: Copy state machine & due_date validation
      const bobCopy = (
        await app.inject({ method: 'POST', url: `/api/clubs/${club.id}/copies`, headers: bob.headers, payload: { title: 'Bob Book' } })
      ).json();
      // Club owner Alice requesting Bob's copy sets borrower_id = alice.id (never empty!)
      const ownerReq = await app.inject({
        method: 'PATCH',
        url: `/api/clubs/${club.id}/copies/${bobCopy.id}`,
        headers: alice.headers,
        payload: { status: 'requested' }
      });
      assert.equal(ownerReq.statusCode, 200);
      assert.equal(ownerReq.json().status, 'requested');
      assert.equal(ownerReq.json().borrower_id, alice.profile.id);
      // Duplicate request by club owner while already requested is rejected (403)
      assert.equal(
        (
          await app.inject({
            method: 'PATCH',
            url: `/api/clubs/${club.id}/copies/${bobCopy.id}`,
            headers: alice.headers,
            payload: { status: 'requested' }
          })
        ).statusCode,
        403
      );
      // Club owner can still moderate/reset another member's copy to available
      const ownerReset = await app.inject({
        method: 'PATCH',
        url: `/api/clubs/${club.id}/copies/${bobCopy.id}`,
        headers: alice.headers,
        payload: { status: 'available' }
      });
      assert.equal(ownerReset.statusCode, 200);
      assert.equal(ownerReset.json().borrower_id, '');

      // Manager cannot set available/unavailable with a borrower or due_date, cannot set lent without borrower, and invalid due_date rejected
      assert.equal(
        (
          await app.inject({
            method: 'PATCH',
            url: `/api/clubs/${club.id}/copies/${bobCopy.id}`,
            headers: bob.headers,
            payload: { status: 'available', borrower_id: alice.profile.id }
          })
        ).statusCode,
        400
      );
      assert.equal(
        (
          await app.inject({
            method: 'PATCH',
            url: `/api/clubs/${club.id}/copies/${bobCopy.id}`,
            headers: bob.headers,
            payload: { status: 'lent' }
          })
        ).statusCode,
        400
      );
      for (const badDue of ['not-a-date', '2026-02-31', '2026/05/01']) {
        assert.equal(
          (
            await app.inject({
              method: 'PATCH',
              url: `/api/clubs/${club.id}/copies/${bobCopy.id}`,
              headers: bob.headers,
              payload: { status: 'lent', borrower_id: alice.profile.id, due_date: badDue }
            })
          ).statusCode,
          400,
          `copy rejected due_date=${badDue}`
        );
      }

      // B2: Departing member cleanup (releases requested copies, marks owned un-lent unavailable, keeps lent intact, removes open-poll votes)
      const aliceCopy = (
        await app.inject({ method: 'POST', url: `/api/clubs/${club.id}/copies`, headers: alice.headers, payload: { title: 'Alice Copy' } })
      ).json();
      await app.inject({
        method: 'PATCH',
        url: `/api/clubs/${club.id}/copies/${aliceCopy.id}`,
        headers: charlie.headers,
        payload: { status: 'requested' }
      });
      const charlieAvailCopy = (
        await app.inject({ method: 'POST', url: `/api/clubs/${club.id}/copies`, headers: charlie.headers, payload: { title: 'Charlie Avail' } })
      ).json();
      const charlieLentCopy = (
        await app.inject({ method: 'POST', url: `/api/clubs/${club.id}/copies`, headers: charlie.headers, payload: { title: 'Charlie Lent' } })
      ).json();
      await app.inject({
        method: 'PATCH',
        url: `/api/clubs/${club.id}/copies/${charlieLentCopy.id}`,
        headers: charlie.headers,
        payload: { status: 'lent', borrower_id: bob.profile.id, due_date: '2026-12-15' }
      });
      const openPoll = (
        await app.inject({
          method: 'POST',
          url: `/api/clubs/${club.id}/polls`,
          headers: alice.headers,
          payload: { title: 'Open Poll', options: [{ title: 'Moby-Dick' }] }
        })
      ).json();
      await app.inject({
        method: 'POST',
        url: `/api/clubs/${club.id}/polls/${openPoll.id}/vote`,
        headers: charlie.headers,
        payload: { option_id: openPoll.options[0].id }
      });

      // Charlie leaves the club
      assert.equal(
        (await app.inject({ method: 'DELETE', url: `/api/clubs/${club.id}/membership`, headers: charlie.headers })).statusCode,
        200
      );

      const copiesAfter = (await app.inject({ method: 'GET', url: `/api/clubs/${club.id}/copies`, headers: alice.headers })).json();
      const aliceCopyAfter = copiesAfter.find((c) => c.id === aliceCopy.id);
      assert.equal(aliceCopyAfter.status, 'available');
      assert.equal(aliceCopyAfter.borrower_id, '');
      const charlieAvailAfter = copiesAfter.find((c) => c.id === charlieAvailCopy.id);
      assert.equal(charlieAvailAfter.status, 'unavailable');
      const charlieLentAfter = copiesAfter.find((c) => c.id === charlieLentCopy.id);
      assert.equal(charlieLentAfter.status, 'lent', 'actively lent copy custody record preserved');
      assert.equal(charlieLentAfter.borrower_id, bob.profile.id);

      const pollsAfter = (await app.inject({ method: 'GET', url: `/api/clubs/${club.id}/polls`, headers: alice.headers })).json();
      const openPollAfter = pollsAfter.find((p) => p.id === openPoll.id);
      assert.equal(totalVotes(openPollAfter), 0, 'departed member vote removed from open poll');

      // B12: Populated club cascade deletion when remaining members leave
      await app.inject({
        method: 'POST',
        url: `/api/clubs/${club.id}/threads/${validThread.id}/messages`,
        headers: alice.headers,
        payload: { body: 'Final note before cascade' }
      });
      await app.inject({ method: 'DELETE', url: `/api/clubs/${club.id}/membership`, headers: alice.headers });
      const lastLeave = await app.inject({ method: 'DELETE', url: `/api/clubs/${club.id}/membership`, headers: bob.headers });
      assert.equal(lastLeave.statusCode, 200);
      assert.equal(lastLeave.json().club_deleted, true);

      for (const table of ['clubs', 'club_members', 'club_threads', 'club_messages', 'club_polls', 'club_poll_options', 'club_copies']) {
        const col = table === 'clubs' ? 'id' : 'club_id';
        assert.equal(
          db.prepare(`SELECT COUNT(*) AS c FROM ${table} WHERE ${col} = ?`).get(club.id).c,
          0,
          `${table} cascaded cleanly on club deletion`
        );
      }
    } finally {
      await app.close();
    }
  });

  test('B5: FOLIO_MODE=clubs and invalid FOLIO_MODE=club never create personal dirs or demo books on import, and programmatic buildApp({ mode: "all" }) works cleanly', () => {
    // 1. Subprocess with FOLIO_MODE=clubs creates only folio.db* and can still programmatically buildApp({ mode: 'all' })
    const clubsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'folio-b5-clubs-'));
    const invalidDir = fs.mkdtempSync(path.join(os.tmpdir(), 'folio-b5-invalid-'));
    try {
      const clubsOut = execFileSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `
          import fs from 'node:fs';
          import { db, closeDb } from './server/db.mjs';
          import { buildApp } from './server/app.mjs';
          const beforeDirs = fs.readdirSync(process.env.DATA_DIR).sort();
          const beforeBooks = db.prepare('SELECT COUNT(*) AS c FROM books').get().c;
          const app = await buildApp({ logLevel: 'silent', mode: 'all', auth: { username: 'folio', password: '' } });
          const afterBooks = db.prepare('SELECT COUNT(*) AS c FROM books').get().c;
          await app.close();
          closeDb();
          console.log(JSON.stringify({ beforeDirs, beforeBooks, afterBooks }));
          `
        ],
        { env: { ...process.env, DATA_DIR: clubsDir, FOLIO_MODE: 'clubs' }, encoding: 'utf8' }
      );
      const parsed = JSON.parse(clubsOut.trim());
      assert.equal(parsed.beforeDirs.includes('epubs'), false);
      assert.equal(parsed.beforeDirs.includes('covers'), false);
      assert.equal(parsed.beforeBooks, 0);
      assert.equal(parsed.afterBooks, 8, 'programmatic buildApp({ mode: "all" }) initialized personal library cleanly');

      // 2. Subprocess with invalid FOLIO_MODE=club fails with FOLIO_CONFIG without creating personal dirs or demo books
      const invalidOut = execFileSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `
          import fs from 'node:fs';
          import { db, closeDb } from './server/db.mjs';
          import { buildApp } from './server/app.mjs';
          let code = '';
          try { await buildApp({ logLevel: 'silent' }); } catch (err) { code = err?.code || ''; }
          const dirs = fs.readdirSync(process.env.DATA_DIR).sort();
          const books = db.prepare('SELECT COUNT(*) AS c FROM books').get().c;
          closeDb();
          console.log(JSON.stringify({ code, dirs, books }));
          `
        ],
        { env: { ...process.env, DATA_DIR: invalidDir, FOLIO_MODE: 'club' }, encoding: 'utf8' }
      );
      const inv = JSON.parse(invalidOut.trim());
      assert.equal(inv.code, 'FOLIO_CONFIG');
      assert.equal(inv.dirs.includes('epubs'), false);
      assert.equal(inv.dirs.includes('covers'), false);
      assert.equal(inv.books, 0);
    } finally {
      removeDir(clubsDir);
      removeDir(invalidDir);
    }
  });

  test('S2, B7, B12: per-IP SSE cap (20 streams), SSE kick on leave, SSE session expiry eviction, and legacy pre-clubs DB upgrade', async () => {
    const app = await buildApp({
      logLevel: 'silent',
      distDir,
      auth: { username: 'folio', password: '' },
      clubsAuth: {
        clubSecret: 'r1-sse-ip-cap-and-expiry-secret-0123456789',
        sessionTtlMs: 60_000,
        rateLimits: { auth: { max: 100, windowMs: 60_000 }, join: { max: 100, windowMs: 60_000 }, write: { max: 200, windowMs: 60_000 } }
      }
    });
    const opened = [];
    try {
      const baseUrl = await app.listen({ port: 0, host: '127.0.0.1' });
      const u1 = await createLocalUser(app, 'IP Cap 1');
      const u2 = await createLocalUser(app, 'IP Cap 2');
      const u3 = await createLocalUser(app, 'IP Cap 3');
      const club = (
        await app.inject({ method: 'POST', url: '/api/clubs', headers: u1.headers, payload: { name: 'IP Cap Club' } })
      ).json();
      for (const u of [u2, u3]) {
        await app.inject({ method: 'POST', url: '/api/clubs/join', headers: u.headers, payload: { invite_code: club.invite_code } });
      }

      // S2: Per-IP SSE cap (20 total across profiles from 127.0.0.1 -> 21st returns 429 even for a fresh profile!)
      for (const u of [u1, u2]) {
        for (let i = 0; i < 10; i++) {
          const c = await openSseClient(baseUrl, club.id, u.token);
          opened.push(c);
          await waitFor(() => c.events.find((e) => e.event === 'ready'), 5000, 'ip cap ready');
        }
      }
      const twentyFirst = await app.inject({ method: 'GET', url: `/api/clubs/${club.id}/events`, headers: u3.headers });
      assert.equal(twentyFirst.statusCode, 429, '21st stream from same IP blocked by MAX_SSE_PER_IP=20');
      while (opened.length) opened.pop().close();

      // Wait for disconnect cleanup
      await waitFor(
        async () => {
          const probe = await openSseClient(baseUrl, club.id, u3.token).catch(() => null);
          if (probe) {
            probe.close();
            return true;
          }
          return false;
        },
        3000,
        'ip cap freed after close'
      );

      // B12: SSE stream kicked cleanly when member leaves via DELETE .../membership
      let kickedOnLeave = false;
      const leaveWatch = new Promise((resolve) => {
        const req = http.get(
          new URL(`/api/clubs/${club.id}/events`, baseUrl),
          { agent: false, headers: { Authorization: `Bearer ${u3.token}` } },
          (res) => {
            res.resume();
            res.on('end', () => { kickedOnLeave = true; resolve(true); });
            res.on('close', () => { kickedOnLeave = true; resolve(true); });
          }
        );
        req.on('error', () => { kickedOnLeave = true; resolve(true); });
      });
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(
        (await app.inject({ method: 'DELETE', url: `/api/clubs/${club.id}/membership`, headers: u3.headers })).statusCode,
        200
      );
      await Promise.race([
        leaveWatch,
        new Promise((_, reject) => setTimeout(() => reject(new Error('SSE stream not closed on leave')), 3000))
      ]);
      assert.equal(kickedOnLeave, true);

      // B7: SSE stream evicted on broadcast when session expires in club_sessions
      let evictedOnExpiry = false;
      const expiryWatch = new Promise((resolve) => {
        const req = http.get(
          new URL(`/api/clubs/${club.id}/events`, baseUrl),
          { agent: false, headers: { Authorization: `Bearer ${u2.token}` } },
          (res) => {
            res.resume();
            res.on('end', () => { evictedOnExpiry = true; resolve(true); });
            res.on('close', () => { evictedOnExpiry = true; resolve(true); });
          }
        );
        req.on('error', () => { evictedOnExpiry = true; resolve(true); });
      });
      await new Promise((r) => setTimeout(r, 40));
      // Expire u2's session in DB and trigger an event
      db.prepare('UPDATE club_sessions SET expires_at = ? WHERE profile_id = ?').run(nowSec() - 10, u2.profile.id);
      await app.inject({ method: 'PUT', url: `/api/clubs/${club.id}/progress`, headers: u1.headers, payload: { progress_pct: 12 } });
      await Promise.race([
        expiryWatch,
        new Promise((_, reject) => setTimeout(() => reject(new Error('SSE stream not closed on session expiry')), 3000))
      ]);
      assert.equal(evictedOnExpiry, true);
    } finally {
      while (opened.length) opened.pop().close();
      await app.close();
    }

    // B12: Upgrading a legacy pre-clubs folio.db (only v1.0 shelves/books tables) runs cleanly with Book Clubs routes
    const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'folio-b12-legacy-'));
    try {
      const out = execFileSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `
          import path from 'node:path';
          import { DatabaseSync } from 'node:sqlite';
          const legacyDb = new DatabaseSync(path.join(process.env.DATA_DIR, 'folio.db'));
          legacyDb.exec(\`
            CREATE TABLE shelves (id TEXT PRIMARY KEY, name TEXT NOT NULL, room TEXT NOT NULL, color TEXT NOT NULL DEFAULT '#e2729b', sort_order INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT (datetime('now')));
            CREATE TABLE books (id TEXT PRIMARY KEY, title TEXT NOT NULL, author TEXT NOT NULL, year TEXT NOT NULL DEFAULT '', isbn TEXT NOT NULL DEFAULT '', pages INTEGER NOT NULL DEFAULT 300, shelf_id TEXT REFERENCES shelves(id) ON DELETE SET NULL, slot_index INTEGER NOT NULL DEFAULT 0, cover_url TEXT NOT NULL DEFAULT '', spine_color TEXT NOT NULL DEFAULT '', spine_dark TEXT NOT NULL DEFAULT '', epub_path TEXT NOT NULL DEFAULT '', file_size_bytes INTEGER NOT NULL DEFAULT 0, source_name TEXT NOT NULL DEFAULT '', marginalia TEXT NOT NULL DEFAULT '', kindle_status TEXT NOT NULL DEFAULT 'none', reading_progress INTEGER NOT NULL DEFAULT 0, edition_label TEXT NOT NULL DEFAULT '', catalog_no TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL DEFAULT (datetime('now')));
            INSERT INTO shelves (id, name, room, sort_order) VALUES ('legacy-1', 'Oak', 'Study', 1);
            INSERT INTO books (id, title, author, shelf_id, slot_index) VALUES ('bk-1', 'Legacy Book', 'Old Author', 'legacy-1', 0);
          \`);
          legacyDb.close();
          const { buildApp } = await import('./server/app.mjs');
          const { closeDb } = await import('./server/db.mjs');
          const app = await buildApp({ logLevel: 'silent', auth: { username: 'folio', password: '' } });
          const books = (await app.inject({ method: 'GET', url: '/api/books' })).json();
          const signup = (await app.inject({ method: 'POST', url: '/api/clubs/auth/local', payload: { display_name: 'Legacy Reader' } })).json();
          const club = (await app.inject({ method: 'POST', url: '/api/clubs', headers: { authorization: 'Bearer ' + signup.token }, payload: { name: 'Upgraded Club' } })).json();
          await app.close();
          closeDb();
          console.log(JSON.stringify({ booksCount: books.length, firstBook: books[0]?.title, clubName: club.name }));
          `
        ],
        { env: { ...process.env, DATA_DIR: legacyDir, FOLIO_MODE: 'all' }, encoding: 'utf8' }
      );
      const parsed = JSON.parse(out.trim());
      assert.equal(parsed.booksCount, 1);
      assert.equal(parsed.firstBook, 'Legacy Book');
      assert.equal(parsed.clubName, 'Upgraded Club');
    } finally {
      removeDir(legacyDir);
    }
  });
});

// ── 12. Round 2 Security & Lifecycle Regression Guards ──

describe('Round 2 security and lifecycle regression guards', () => {
  test('R2A-1: SSE enforces Origin/Referer on plain-HTTP LAN (no Sec-Fetch-*) and rejects non-empty Sec-Fetch-Dest / nested-navigate', async () => {
    const app = await buildApp({
      logLevel: 'silent',
      distDir,
      allowedOrigins: parseAllowedOrigins('https://trusted.example'),
      auth: { username: 'folio', password: '' },
      clubsAuth: { clubSecret: 'r2a1-sse-origin-guard-secret-0123456789' }
    });
    let okStream;
    let allowedOriginStream;
    let lanMatchStream;
    try {
      const baseUrl = await app.listen({ port: 0, host: '127.0.0.1' });
      const user = await createLocalUser(app, 'LAN SSE User');
      const club = (
        await app.inject({ method: 'POST', url: '/api/clubs', headers: user.headers, payload: { name: 'LAN Club' } })
      ).json();

      // Reject plain-HTTP LAN foreign-port Origin, Origin: null, malformed Origin, foreign Referer,
      // Sec-Fetch-Mode: nested-navigate, and any non-empty Sec-Fetch-Dest (image, script, fencedframe)
      const blockedCases = [
        ['LAN foreign port Origin', { host: '192.168.1.50:3001', origin: 'http://192.168.1.50:8083' }],
        ['Origin null', { host: '192.168.1.50:3001', origin: 'null' }],
        ['malformed Origin', { host: '192.168.1.50:3001', origin: 'not-a-url' }],
        ['foreign Referer', { host: '192.168.1.50:3001', referer: 'http://evil.example/attack.html' }],
        ['nested-navigate mode', { 'sec-fetch-mode': 'nested-navigate', 'sec-fetch-site': 'same-origin' }],
        ['image dest', { 'sec-fetch-dest': 'image', 'sec-fetch-site': 'same-origin' }],
        ['script dest', { 'sec-fetch-dest': 'script', 'sec-fetch-site': 'same-origin' }],
        ['fencedframe dest', { 'sec-fetch-dest': 'fencedframe', 'sec-fetch-site': 'same-origin' }]
      ];
      for (const [label, extraHeaders] of blockedCases) {
        const res = await app.inject({
          method: 'GET',
          url: `/api/clubs/${club.id}/events`,
          headers: { cookie: user.cookie, ...extraHeaders }
        });
        assert.equal(res.statusCode, 403, `${label} must be rejected with 403`);
      }

      // Same-origin EventSource (Sec-Fetch-Dest: empty, Sec-Fetch-Site: same-origin) succeeds
      okStream = await new Promise((resolve, reject) => {
        const req = http.get(
          new URL(`/api/clubs/${club.id}/events`, baseUrl),
          {
            agent: false,
            headers: { Cookie: user.cookie, 'Sec-Fetch-Site': 'same-origin', 'Sec-Fetch-Mode': 'cors', 'Sec-Fetch-Dest': 'empty' }
          },
          (res) => {
            res.resume();
            resolve({ statusCode: res.statusCode, close: () => { req.destroy(); res.destroy(); } });
          }
        );
        req.on('error', reject);
      });
      assert.equal(okStream.statusCode, 200);

      // Configured FOLIO_ALLOWED_ORIGINS without Sec-Fetch-* succeeds
      allowedOriginStream = await new Promise((resolve, reject) => {
        const req = http.get(
          new URL(`/api/clubs/${club.id}/events`, baseUrl),
          { agent: false, headers: { Authorization: `Bearer ${user.token}`, Origin: 'https://trusted.example' } },
          (res) => {
            res.resume();
            resolve({ statusCode: res.statusCode, close: () => { req.destroy(); res.destroy(); } });
          }
        );
        req.on('error', reject);
      });
      assert.equal(allowedOriginStream.statusCode, 200);

      // Plain-HTTP LAN matching Origin (same host & port, no Sec-Fetch-*) succeeds
      const parsed = new URL(baseUrl);
      lanMatchStream = await new Promise((resolve, reject) => {
        const req = http.get(
          new URL(`/api/clubs/${club.id}/events`, baseUrl),
          { agent: false, headers: { Cookie: user.cookie, Origin: `http://${parsed.host}` } },
          (res) => {
            res.resume();
            resolve({ statusCode: res.statusCode, close: () => { req.destroy(); res.destroy(); } });
          }
        );
        req.on('error', reject);
      });
      assert.equal(lanMatchStream.statusCode, 200);
    } finally {
      okStream?.close();
      allowedOriginStream?.close();
      lanMatchStream?.close();
      await app.close();
    }
  });

  test('R2A-2, R2B-1, R2B-2: dual Bearer+Cookie logout revokes both sessions, deletes club_sessions rows, closes cookie SSE, prunes on startup, and rate-limits logout', async () => {
    const app = await buildApp({
      logLevel: 'silent',
      distDir,
      auth: { username: 'folio', password: '' },
      clubsAuth: {
        clubSecret: 'r2a2-dual-logout-prune-secret-0123456789',
        rateLimits: { auth: { max: 100, windowMs: 60_000 }, write: { max: 50, windowMs: 60_000 } }
      }
    });

    try {
      const baseUrl = await app.listen({ port: 0, host: '127.0.0.1' });
      const u1 = await createLocalUser(app, 'Bearer Session');
      const u2 = await createLocalUser(app, 'Cookie Session');
      const club = (
        await app.inject({ method: 'POST', url: '/api/clubs', headers: u2.headers, payload: { name: 'Dual Logout Club' } })
      ).json();

      // Open SSE stream authenticated via u2's cookie
      let cookieSseClosed = false;
      const sseDone = new Promise((resolve) => {
        const req = http.get(
          new URL(`/api/clubs/${club.id}/events`, baseUrl),
          { agent: false, headers: { Cookie: u2.cookie } },
          (res) => {
            res.resume();
            res.on('end', () => { cookieSseClosed = true; resolve(true); });
            res.on('close', () => { cookieSseClosed = true; resolve(true); });
          }
        );
        req.on('error', () => { cookieSseClosed = true; resolve(true); });
      });
      await new Promise((r) => setTimeout(r, 40));

      // Logout with BOTH Bearer u1 AND Cookie u2 -> BOTH must be revoked & physically deleted from club_sessions
      const dualLogout = await app.inject({
        method: 'POST',
        url: '/api/clubs/auth/logout',
        headers: { authorization: `Bearer ${u1.token}`, cookie: u2.cookie }
      });
      assert.equal(dualLogout.statusCode, 200);
      assert.equal((await app.inject({ method: 'GET', url: '/api/clubs/profile', headers: u1.headers })).statusCode, 401);
      assert.equal((await app.inject({ method: 'GET', url: '/api/clubs/profile', headers: { cookie: u2.cookie } })).statusCode, 401);
      assert.equal(db.prepare('SELECT COUNT(*) AS c FROM club_sessions WHERE profile_id IN (?, ?)').get(u1.profile.id, u2.profile.id).c, 0);

      await Promise.race([
        sseDone,
        new Promise((_, reject) => setTimeout(() => reject(new Error('Cookie SSE stream not closed on dual-cred logout')), 3000))
      ]);
      assert.equal(cookieSseClosed, true);

      // Logout with invalid Bearer + valid Cookie MUST still revoke valid Cookie
      const u3 = await createLocalUser(app, 'Invalid Bearer Valid Cookie');
      const mixedLogout = await app.inject({
        method: 'POST',
        url: '/api/clubs/auth/logout',
        headers: { authorization: 'Bearer invalid-token', cookie: u3.cookie }
      });
      assert.equal(mixedLogout.statusCode, 200);
      assert.equal((await app.inject({ method: 'GET', url: '/api/clubs/profile', headers: { cookie: u3.cookie } })).statusCode, 401);
      assert.equal(db.prepare('SELECT COUNT(*) AS c FROM club_sessions WHERE profile_id = ?').get(u3.profile.id).c, 0);

      // R2B-1: Expired and legacy revoked_at rows are pruned on createClubsAuth() / buildApp() startup
      db.prepare("INSERT INTO club_sessions (id, profile_id, expires_at, revoked_at) VALUES (?, ?, ?, '')").run(
        'cses-expired-prune',
        u1.profile.id,
        nowSec() - 100
      );
      db.prepare("INSERT INTO club_sessions (id, profile_id, expires_at, revoked_at) VALUES (?, ?, ?, datetime('now'))").run(
        'cses-revoked-prune',
        u1.profile.id,
        nowSec() + 3600
      );
      const restarted = await buildApp({
        logLevel: 'silent',
        distDir,
        auth: { username: 'folio', password: '' },
        clubsAuth: {
          clubSecret: 'r2a2-dual-logout-prune-secret-0123456789',
          rateLimits: { write: { max: 2, windowMs: 60_000 } }
        }
      });
      try {
        assert.equal(
          db.prepare("SELECT COUNT(*) AS c FROM club_sessions WHERE id IN ('cses-expired-prune', 'cses-revoked-prune')").get().c,
          0
        );
        // R2A-2: POST /api/clubs/auth/logout enforces write rate limit
        assert.equal((await restarted.inject({ method: 'POST', url: '/api/clubs/auth/logout' })).statusCode, 200);
        assert.equal((await restarted.inject({ method: 'POST', url: '/api/clubs/auth/logout' })).statusCode, 200);
        const throttledLogout = await restarted.inject({ method: 'POST', url: '/api/clubs/auth/logout' });
        assert.equal(throttledLogout.statusCode, 429);
        assert.ok(Number(throttledLogout.headers['retry-after']) >= 1);
      } finally {
        await restarted.close();
      }
    } finally {
      await app.close();
    }
  });

  test('R2A-3, R2B-3, R2A-4: JWKS single cold-start fetch, concurrent unknown-kid single forced fetch, cold empty 503, and persistent OIDC replay protection across restarts', async () => {
    const rsa1 = makeRsaKey('r2-rsa-1');
    const rsaUnknown = makeRsaKey('r2-rsa-unknown');
    let jwksMode = 'normal'; // 'normal' | 'empty'
    let hits = 0;
    const jwks = await mockUpstream(async (_req, res) => {
      hits += 1;
      await new Promise((r) => setTimeout(r, 20));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ keys: jwksMode === 'empty' ? [] : [rsa1.jwk] }));
    });

    const mint = (claims = {}, key = rsa1) => {
      const now = nowSec();
      return signJwt({
        header: { alg: 'RS256', typ: 'JWT', kid: key.kid },
        payload: {
          iss: 'https://accounts.google.com',
          aud: 'r2-web-client.apps.googleusercontent.com',
          sub: 'r2-google-sub',
          email: 'r2@example.com',
          email_verified: true,
          iat: now,
          exp: now + 600,
          ...claims
        },
        privateKey: key.privateKey
      });
    };

    try {
      // 1. Cold-start unknown kid triggers ONLY 1 JWKS fetch (not 2)
      const coldUnknownApp = await buildApp({
        logLevel: 'silent',
        distDir,
        auth: { username: 'folio', password: '' },
        clubsAuth: {
          googleClientIds: 'r2-web-client.apps.googleusercontent.com',
          googleJwksUrl: `${jwks.origin}/certs`,
          allowPrivateJwks: true,
          clubSecret: 'r2a3-cold-unknown-secret-material-012345'
        }
      });
      try {
        hits = 0;
        const res = await coldUnknownApp.inject({
          method: 'POST',
          url: '/api/clubs/auth/google',
          payload: { id_token: mint({ jti: 'cold-unknown-1' }, rsaUnknown) }
        });
        assert.equal(res.statusCode, 401);
        assert.equal(hits, 1, 'cold start unknown kid must trigger exactly 1 JWKS fetch');
      } finally {
        await coldUnknownApp.close();
      }

      // 2. Cold-start empty JWKS returns 503 with ONLY 1 fetch (never caches empty or returns 401)
      const coldEmptyApp = await buildApp({
        logLevel: 'silent',
        distDir,
        auth: { username: 'folio', password: '' },
        clubsAuth: {
          googleClientIds: 'r2-web-client.apps.googleusercontent.com',
          googleJwksUrl: `${jwks.origin}/certs`,
          allowPrivateJwks: true,
          clubSecret: 'r2a3-cold-empty-secret-material-01234567'
        }
      });
      try {
        jwksMode = 'empty';
        hits = 0;
        const res = await coldEmptyApp.inject({
          method: 'POST',
          url: '/api/clubs/auth/google',
          payload: { id_token: mint({ jti: 'cold-empty-1' }, rsa1) }
        });
        assert.equal(res.statusCode, 503);
        assert.equal(hits, 1, 'cold start empty JWKS must trigger exactly 1 fetch and return 503');
      } finally {
        await coldEmptyApp.close();
        jwksMode = 'normal';
      }

      // 3. Warm cache + 5 concurrent unknown-kid requests trigger ONLY 1 forced fetch (no cooldown race)
      const concApp = await buildApp({
        logLevel: 'silent',
        distDir,
        auth: { username: 'folio', password: '' },
        clubsAuth: {
          googleClientIds: 'r2-web-client.apps.googleusercontent.com',
          googleJwksUrl: `${jwks.origin}/certs`,
          allowPrivateJwks: true,
          jwksRefreshCooldownMs: 60_000,
          clubSecret: 'r2a3-concurrent-secret-material-01234567'
        }
      });
      const persistReplayToken = mint({ jti: 'r2a4-persist-replay-tok' }, rsa1);
      try {
        // Prime cache AND consume persistReplayToken on instance #1
        assert.equal(
          (await concApp.inject({ method: 'POST', url: '/api/clubs/auth/google', payload: { id_token: persistReplayToken } })).statusCode,
          200
        );
        const hitsAfterPrime = hits;
        const concurrent = await Promise.all(
          Array.from({ length: 5 }, (_, i) =>
            concApp.inject({
              method: 'POST',
              url: '/api/clubs/auth/google',
              payload: { id_token: mint({ jti: `conc-unk-${i}` }, rsaUnknown) }
            })
          )
        );
        for (const r of concurrent) assert.equal(r.statusCode, 401);
        assert.equal(hits - hitsAfterPrime, 1, '5 concurrent unknown-kid requests must trigger exactly 1 forced JWKS fetch');
      } finally {
        await concApp.close();
      }

      // 4. R2A-4: Replaying persistReplayToken against a BRAND-NEW buildApp() instance is rejected (401)
      //    and expired rows in club_consumed_tokens are pruned on startup.
      db.prepare('INSERT INTO club_consumed_tokens (digest, expires_at) VALUES (?, ?)').run('expired-digest-prune', nowSec() - 10);
      const restartedApp = await buildApp({
        logLevel: 'silent',
        distDir,
        auth: { username: 'folio', password: '' },
        clubsAuth: {
          googleClientIds: 'r2-web-client.apps.googleusercontent.com',
          googleJwksUrl: `${jwks.origin}/certs`,
          allowPrivateJwks: true,
          clubSecret: 'r2a4-restarted-secret-material-012345678'
        }
      });
      try {
        assert.equal(db.prepare("SELECT COUNT(*) AS c FROM club_consumed_tokens WHERE digest = 'expired-digest-prune'").get().c, 0);
        const replayed = await restartedApp.inject({
          method: 'POST',
          url: '/api/clubs/auth/google',
          payload: { id_token: persistReplayToken }
        });
        assert.equal(replayed.statusCode, 401, 'OIDC ID token replay must be rejected even after server restart');
      } finally {
        await restartedApp.close();
      }
    } finally {
      await jwks.close();
    }
  });

  test('R2B-4: DELETE /api/clubs/:id/membership removes votes on active open polls but preserves tallies on polls past closes_at', async () => {
    const app = await buildApp({
      logLevel: 'silent',
      distDir,
      auth: { username: 'folio', password: '' },
      clubsAuth: { clubSecret: 'r2b4-closed-poll-tally-secret-0123456789' }
    });
    try {
      const alice = await createLocalUser(app, 'Poll Owner');
      const bob = await createLocalUser(app, 'Departing Voter');
      const club = (
        await app.inject({ method: 'POST', url: '/api/clubs', headers: alice.headers, payload: { name: 'Tally Club' } })
      ).json();
      await app.inject({ method: 'POST', url: '/api/clubs/join', headers: bob.headers, payload: { invite_code: club.invite_code } });

      const activePoll = (
        await app.inject({
          method: 'POST',
          url: `/api/clubs/${club.id}/polls`,
          headers: alice.headers,
          payload: { title: 'Still Open Poll', closes_at: '2099-01-01T00:00:00Z', options: [{ title: 'Dune' }] }
        })
      ).json();
      const soonClosingPoll = (
        await app.inject({
          method: 'POST',
          url: `/api/clubs/${club.id}/polls`,
          headers: alice.headers,
          payload: { title: 'Closed Before Leave Poll', closes_at: '2099-01-01T00:00:00Z', options: [{ title: 'Solaris' }] }
        })
      ).json();

      // Bob votes on both polls while open
      assert.equal(
        (
          await app.inject({
            method: 'POST',
            url: `/api/clubs/${club.id}/polls/${activePoll.id}/vote`,
            headers: bob.headers,
            payload: { option_id: activePoll.options[0].id }
          })
        ).statusCode,
        200
      );
      assert.equal(
        (
          await app.inject({
            method: 'POST',
            url: `/api/clubs/${club.id}/polls/${soonClosingPoll.id}/vote`,
            headers: bob.headers,
            payload: { option_id: soonClosingPoll.options[0].id }
          })
        ).statusCode,
        200
      );

      // Simulate closes_at passing on soonClosingPoll before Bob leaves
      db.prepare('UPDATE club_polls SET closes_at = ? WHERE id = ?').run('2020-01-01T00:00:00Z', soonClosingPoll.id);

      assert.equal(
        (await app.inject({ method: 'DELETE', url: `/api/clubs/${club.id}/membership`, headers: bob.headers })).statusCode,
        200
      );

      const polls = (await app.inject({ method: 'GET', url: `/api/clubs/${club.id}/polls`, headers: alice.headers })).json();
      const activeAfter = polls.find((p) => p.id === activePoll.id);
      const closedAfter = polls.find((p) => p.id === soonClosingPoll.id);
      assert.equal(totalVotes(activeAfter), 0, 'vote on active open poll must be removed');
      assert.equal(totalVotes(closedAfter), 1, 'vote on past-closes_at poll must remain immutable prior to promote');
    } finally {
      await app.close();
    }
  });
});
