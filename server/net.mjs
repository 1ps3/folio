// Outbound HTTP for everything Folio fetches on someone's behalf: catalog
// searches, cover images and EPUB downloads.
//
// Several of those URLs come from outside (an OPDS feed's links, a search result
// posted back by the browser), so every request is checked against a network
// policy before it connects:
//
//   * only http: and https:
//   * link-local, multicast and unspecified addresses are never reachable
//     (169.254.169.254 cloud metadata lives there)
//   * loopback and private-network addresses are reachable only for hosts the
//     caller explicitly allows, which in practice means servers the user added
//     under Directories
//
// The check runs on the address the socket actually connects to (a guarded DNS
// lookup), and again on every redirect hop, so a public name that resolves or
// redirects to an internal address is refused too.

import dns from 'node:dns';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { Transform, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import zlib from 'node:zlib';
import { UserError } from './errors.mjs';

export const USER_AGENT = 'FolioLibrary/1.0 (Self-Hosted Personal Book Hub)';

const NEVER = new net.BlockList();
NEVER.addSubnet('0.0.0.0', 8, 'ipv4');
NEVER.addSubnet('169.254.0.0', 16, 'ipv4');
NEVER.addSubnet('192.0.0.0', 24, 'ipv4'); // IETF protocol assignments
NEVER.addSubnet('192.0.2.0', 24, 'ipv4'); // TEST-NET-1 documentation
NEVER.addSubnet('192.88.99.0', 24, 'ipv4'); // deprecated 6to4 relay anycast (RFC 7526)
NEVER.addSubnet('198.18.0.0', 15, 'ipv4'); // benchmarking (RFC 2544)
NEVER.addSubnet('198.51.100.0', 24, 'ipv4'); // TEST-NET-2 documentation
NEVER.addSubnet('203.0.113.0', 24, 'ipv4'); // TEST-NET-3 documentation
NEVER.addSubnet('224.0.0.0', 4, 'ipv4');
NEVER.addSubnet('240.0.0.0', 4, 'ipv4');
NEVER.addAddress('::', 'ipv6');
NEVER.addRange('::2', '::ffff:ffff', 'ipv6'); // deprecated IPv4-compatible ::/96 (keeps ::1 private)
NEVER.addSubnet('::ffff:0:0:0', 96, 'ipv6'); // RFC 2765 SIIT IPv4-translated
NEVER.addSubnet('64:ff9b::', 96, 'ipv6'); // NAT64 well-known
NEVER.addSubnet('64:ff9b:1::', 48, 'ipv6'); // NAT64 local-use
NEVER.addSubnet('100::', 64, 'ipv6'); // discard-only
NEVER.addSubnet('100:0:0:1::', 64, 'ipv6'); // dummy IPv6 prefix (RFC 9780)
NEVER.addSubnet('2001::', 32, 'ipv6'); // Teredo tunneling (RFC 4380)
NEVER.addSubnet('2001:2::', 48, 'ipv6'); // benchmarking (RFC 5180)
NEVER.addSubnet('2001:10::', 28, 'ipv6'); // deprecated ORCHID (RFC 4843)
NEVER.addSubnet('2001:20::', 28, 'ipv6'); // ORCHIDv2 (RFC 7343)
NEVER.addSubnet('2001:30::', 28, 'ipv6'); // Drone Remote ID (RFC 9374)
NEVER.addSubnet('2001:db8::', 32, 'ipv6'); // documentation
NEVER.addSubnet('2002::', 16, 'ipv6'); // 6to4
NEVER.addSubnet('3fff::', 20, 'ipv6'); // documentation (RFC 9637)
NEVER.addSubnet('5f00::', 16, 'ipv6'); // SRv6 SIDs (RFC 9602)
NEVER.addSubnet('fe80::', 10, 'ipv6');
NEVER.addSubnet('fec0::', 10, 'ipv6'); // deprecated site-local
NEVER.addSubnet('ff00::', 8, 'ipv6');

const PRIVATE = new net.BlockList();
PRIVATE.addSubnet('10.0.0.0', 8, 'ipv4');
PRIVATE.addSubnet('172.16.0.0', 12, 'ipv4');
PRIVATE.addSubnet('192.168.0.0', 16, 'ipv4');
PRIVATE.addSubnet('100.64.0.0', 10, 'ipv4'); // carrier-grade NAT, also Tailscale
PRIVATE.addSubnet('127.0.0.0', 8, 'ipv4');
PRIVATE.addAddress('::1', 'ipv6');
PRIVATE.addSubnet('fc00::', 7, 'ipv6');

/** 'public' | 'private' | 'blocked' for an IP address literal. */
export function classifyAddress(address) {
  const family = net.isIP(address);
  if (!family) return 'blocked';
  const type = family === 6 ? 'ipv6' : 'ipv4';
  try {
    if (NEVER.check(address, type)) return 'blocked';
    if (PRIVATE.check(address, type)) return 'private';
  } catch {
    return 'blocked';
  }
  return 'public';
}

function addressAllowed(address, allowPrivate) {
  const kind = classifyAddress(address);
  return kind === 'public' || (kind === 'private' && allowPrivate);
}

function bareHostname(url) {
  return url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
}

function blockedError(hostname) {
  return new UserError(
    `Folio will not fetch from ${hostname}: it is on a private or reserved network. Add that server under Directories to allow it.`,
    400
  );
}

/**
 * Parses and vets a URL without touching the network.
 * Throws a UserError for anything that is not a plain http(s) URL.
 */
export function parseHttpUrl(input, base) {
  let url;
  try {
    url = input instanceof URL ? new URL(input.href) : new URL(String(input).trim(), base);
  } catch {
    throw new UserError('That is not a valid URL.', 400);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new UserError(`Only http and https URLs are supported (got ${url.protocol.replace(':', '')}).`, 400);
  }
  if (!url.hostname) throw new UserError('That URL has no host name.', 400);
  // Credentials belong in the directory's username and password fields.
  url.username = '';
  url.password = '';
  return url;
}

/** True when the URL's host is an address literal that policy forbids outright. */
export function isForbiddenLiteral(url, allowPrivate) {
  const host = bareHostname(url);
  return net.isIP(host) !== 0 && !addressAllowed(host, allowPrivate);
}

function guardedLookup(allowPrivate) {
  return (hostname, options, callback) => {
    if (typeof options === 'function') {
      callback = options;
      options = {};
    }
    dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
      if (err) return callback(err);
      const allowed = addresses.filter((entry) => addressAllowed(entry.address, allowPrivate));
      if (allowed.length === 0) return callback(blockedError(hostname));
      if (options.all) return callback(null, allowed);
      return callback(null, allowed[0].address, allowed[0].family);
    });
  };
}

function describeNetworkError(err, url) {
  if (err instanceof UserError) return err;
  const host = url.host;
  switch (err?.code) {
    case 'ENOTFOUND':
    case 'EAI_AGAIN':
      return new Error(`Could not find the server ${host}`);
    case 'ECONNREFUSED':
      return new Error(`${host} refused the connection`);
    case 'ECONNRESET':
    case 'EPIPE':
      return new Error(`${host} closed the connection`);
    case 'ETIMEDOUT':
    case 'ESOCKETTIMEDOUT':
      return new Error(`${host} did not respond in time`);
    default:
      return err instanceof Error ? err : new Error(String(err));
  }
}

function requestOnce(url, { headers, allowPrivate, onRequest }) {
  return new Promise((resolve, reject) => {
    const secure = url.protocol === 'https:';
    const req = (secure ? https : http).request(
      {
        protocol: url.protocol,
        hostname: bareHostname(url),
        port: url.port || (secure ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        method: 'GET',
        headers,
        lookup: guardedLookup(allowPrivate),
        // One connection per request: a keep-alive socket opened under one
        // policy must never be reused by a request made under another.
        agent: false
      },
      resolve
    );
    onRequest(req);
    req.on('error', (err) => reject(describeNetworkError(err, url)));
    req.end();
  });
}

const REDIRECT_CODES = new Set([301, 302, 303, 307, 308]);

/**
 * Opens a GET request, following redirects by hand so each hop is re-checked.
 *
 * options:
 *   headers           sent on every hop
 *   authHeaders       an object sent only while the request stays on the origin
 *                     it started on (scheme, host and port), or a function
 *                     (url) => headers that is asked again on every hop
 *   allowPrivateHost  (hostname) => boolean, default: never
 *   timeoutMs         budget for the whole exchange, body included
 *   maxRedirects      default 5
 *
 * Resolves to { res, url, dispose }. The caller must consume or destroy res and
 * then call dispose().
 */
async function open(input, options = {}) {
  const {
    headers = {},
    authHeaders = {},
    allowPrivateHost = () => false,
    timeoutMs = 15000,
    maxRedirects = 5
  } = options;

  let url = parseHttpUrl(input);
  const originHost = url.host;
  const startOrigin = url.origin;
  const authFor =
    typeof authHeaders === 'function' ? authHeaders : (hop) => (hop.origin === startOrigin ? authHeaders : {});
  let active = null;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    active?.destroy(new Error(`${url.host} did not respond within ${Math.round(timeoutMs / 1000)}s`));
  }, timeoutMs);
  const dispose = () => clearTimeout(timer);

  try {
    for (let hop = 0; ; hop++) {
      const allowPrivate = Boolean(allowPrivateHost(bareHostname(url), url));
      if (isForbiddenLiteral(url, allowPrivate)) throw blockedError(bareHostname(url));

      const res = await requestOnce(url, {
        headers: {
          'User-Agent': USER_AGENT,
          Accept: '*/*',
          ...headers,
          ...authFor(url)
        },
        allowPrivate,
        onRequest: (req) => {
          active = req;
        }
      });
      if (timedOut) {
        res.destroy();
        throw new Error(`${url.host} did not respond within ${Math.round(timeoutMs / 1000)}s`);
      }

      if (REDIRECT_CODES.has(res.statusCode) && res.headers.location) {
        res.destroy();
        if (hop >= maxRedirects) throw new Error(`${originHost} redirected too many times`);
        url = parseHttpUrl(res.headers.location, url);
        continue;
      }

      // From here the timer destroys the response body instead of the request.
      active = res;
      return { res, url, dispose };
    }
  } catch (err) {
    dispose();
    throw err;
  }
}

function decodeStreams(res) {
  const encoding = String(res.headers['content-encoding'] || '').toLowerCase().trim();
  if (encoding === 'gzip' || encoding === 'x-gzip') return [zlib.createGunzip()];
  if (encoding === 'deflate') return [zlib.createInflate()];
  if (encoding === 'br') return [zlib.createBrotliDecompress()];
  return [];
}

export function formatBytes(bytes) {
  if (bytes >= 1024 * 1024) return `${Math.round(bytes / (1024 * 1024))} MB`;
  return `${Math.round(bytes / 1024)} KB`;
}

function byteLimit(maxBytes) {
  let seen = 0;
  return new Transform({
    transform(chunk, _encoding, callback) {
      seen += chunk.length;
      if (seen > maxBytes) {
        callback(new UserError(`The response is larger than the ${formatBytes(maxBytes)} limit.`, 502));
      } else {
        callback(null, chunk);
      }
    }
  });
}

/**
 * GETs a URL into memory. Throws on a non-2xx status.
 * Resolves to { status, headers, url, body } where url is the final URL after redirects.
 */
export async function fetchBuffer(input, options = {}) {
  const { maxBytes = 5 * 1024 * 1024 } = options;
  const { res, url, dispose } = await open(input, {
    ...options,
    headers: { 'Accept-Encoding': 'gzip, deflate, br', ...options.headers }
  });
  try {
    if (res.statusCode < 200 || res.statusCode >= 300) {
      res.destroy();
      throw new Error(`HTTP ${res.statusCode}`);
    }
    const chunks = [];
    const sink = new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(chunk);
        callback();
      }
    });
    const decoders = decodeStreams(res);
    // Bound raw compressed wire bytes as well as decompressed output to stop zero-output gzip/br floods.
    const limiters =
      decoders.length > 0 ? [byteLimit(maxBytes + 64 * 1024), ...decoders, byteLimit(maxBytes)] : [byteLimit(maxBytes)];
    await pipeline(res, ...limiters, sink);
    return { status: res.statusCode, headers: res.headers, url: url.href, body: Buffer.concat(chunks) };
  } catch (err) {
    res.destroy();
    throw describeNetworkError(err, url);
  } finally {
    dispose();
  }
}

export async function fetchText(input, options = {}) {
  const result = await fetchBuffer(input, options);
  return { ...result, text: result.body.toString('utf8') };
}

export async function fetchJson(input, options = {}) {
  const result = await fetchBuffer(input, {
    ...options,
    headers: { Accept: 'application/json', ...options.headers }
  });
  try {
    return { ...result, json: JSON.parse(result.body.toString('utf8')) };
  } catch {
    throw new Error('The server did not return valid JSON');
  }
}

/**
 * Streams a URL to destPath. Throws on a non-2xx status or when the body
 * exceeds maxBytes; a partial file is removed. onProgress(bytes, total) is
 * called as the file arrives, when the server said how large it is.
 * Resolves to { bytes, contentType, url }.
 */
export async function downloadToFile(input, destPath, options = {}) {
  const { maxBytes = 200 * 1024 * 1024, onProgress } = options;
  const { res, url, dispose } = await open(input, {
    timeoutMs: 120000,
    ...options,
    headers: { 'Accept-Encoding': 'identity', ...options.headers }
  });
  try {
    if (res.statusCode < 200 || res.statusCode >= 300) {
      res.destroy();
      throw new Error(`Download failed with HTTP ${res.statusCode}`);
    }
    const decoders = decodeStreams(res);
    const declared = Number(res.headers['content-length']);
    if (Number.isFinite(declared) && declared > maxBytes && decoders.length === 0) {
      res.destroy();
      throw new UserError(`The file is larger than the ${formatBytes(maxBytes)} limit.`, 502);
    }
    let bytes = 0;
    const total = declared > 0 && decoders.length === 0 ? declared : 0;
    const counter = new Transform({
      transform(chunk, _encoding, callback) {
        bytes += chunk.length;
        if (total) onProgress?.(bytes, total);
        callback(null, chunk);
      }
    });
    const limiters =
      decoders.length > 0 ? [byteLimit(maxBytes + 64 * 1024), ...decoders, byteLimit(maxBytes)] : [byteLimit(maxBytes)];
    await pipeline(res, ...limiters, counter, fs.createWriteStream(destPath));
    return { bytes, contentType: String(res.headers['content-type'] || ''), url: url.href };
  } catch (err) {
    res.destroy();
    try {
      fs.rmSync(destPath, { force: true });
    } catch {
      // Still held open by the stream or another program; stale .part files are cleared on the next start.
    }
    throw describeNetworkError(err, url);
  } finally {
    dispose();
  }
}
