import crypto from 'node:crypto';
import dns from 'node:dns';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import nodemailer from 'nodemailer';
import { CWA_INGEST_DIR, effectiveCwaIngestDir, getSettingsMap, resolveBookFile } from './db.mjs';
import { validateServerDirPath } from './directories.mjs';
import { UserError, errorMessage } from './errors.mjs';
import { classifyAddress } from './net.mjs';

/** Amazon rejects Send-to-Kindle email attachments above 50 MB. */
const KINDLE_EMAIL_LIMIT_BYTES = 50 * 1024 * 1024;

function clipUnicode(text, max) {
  return String(text).slice(0, max).replace(/[\uD800-\uDBFF]$/, '').toWellFormed();
}

/** A file name that is safe on any filesystem and still readable, accents included. */
export function safeFileBase(text) {
  const clean = clipUnicode(
    String(text ?? '')
      .toWellFormed()
      .replace(/[^\p{L}\p{N}._ -]/gu, '')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/^\.+/, ''),
    120
  ).replace(/[. ]+$/, '');
  if (!clean) return 'book';
  if (/^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\s*\.|$)/i.test(clean)) {
    return clipUnicode(`_${clean}`, 120).replace(/[. ]+$/, '');
  }
  return clean;
}

function validatedIngestDir(settings) {
  const targetDir = effectiveCwaIngestDir(settings);
  validateServerDirPath(targetDir, 'cwa_ingest');
  if (targetDir === CWA_INGEST_DIR && !fs.existsSync(targetDir)) {
    fs.mkdirSync(targetDir, { recursive: true });
  }
  let realTarget;
  try {
    const lstat = fs.lstatSync(targetDir);
    if (lstat.isSymbolicLink() || !lstat.isDirectory()) throw new Error('not a directory');
    realTarget = fs.realpathSync(targetDir);
  } catch {
    throw new UserError(`Folio cannot write to the Calibre-Web-Automated folder ${targetDir}.`, 409);
  }
  validateServerDirPath(realTarget, 'cwa_ingest');
  return realTarget;
}

export function copyToCwaIngest(filePath, baseName) {
  if (!filePath || !fs.existsSync(filePath)) {
    throw new UserError('There is no EPUB on file for this book yet. Fetch one from Dig Next or upload one first.', 409);
  }
  const targetDir = validatedIngestDir();
  const ext = path.extname(filePath) || '.epub';
  const dest = path.join(targetDir, `${safeFileBase(baseName)}${ext}`);
  // Write to a fresh temp file with COPYFILE_EXCL and replace atomically so an existing symlink at dest is never followed.
  const tmp = path.join(targetDir, `.folio-${crypto.randomBytes(6).toString('hex')}.tmp`);
  try {
    fs.copyFileSync(filePath, tmp, fs.constants.COPYFILE_EXCL);
    try {
      if (fs.lstatSync(dest).isSymbolicLink()) fs.unlinkSync(dest);
    } catch {
      // Destination does not exist yet.
    }
    fs.renameSync(tmp, dest);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // Ignore cleanup failure.
    }
    throw err;
  }
  return dest;
}

/** True when someone pointed Folio at Calibre-Web-Automated: docker-compose.yml does, or the setting under Directories. */
export function usesCwa(settings) {
  return Boolean(process.env.CWA_INGEST_DIR || (settings?.cwaIngestDir || '').trim());
}

/** True when Send-to-Kindle is usable via Calibre-Web-Automated ingest or direct SMTP + Kindle email. */
export function isKindleConfigured(settings = getSettingsMap()) {
  return (
    usesCwa(settings) ||
    (Boolean((settings?.smtpHost || '').trim()) && Boolean((settings?.kindleEmail || '').trim()))
  );
}

/** True when an address refers strictly to this machine's loopback interface. */
function isLoopbackAddress(address) {
  const clean = String(address || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (clean === 'localhost' || clean === '::1') return true;
  if (clean.startsWith('127.') && net.isIP(clean) === 4) return true;
  if (clean.startsWith('::ffff:127.')) return true;
  return false;
}

/** Resolves an SMTP host, rejecting NEVER-reachable addresses while keeping both IPv6 and IPv4 failover targets. */
async function resolveSmtpTarget(rawHost) {
  const host = String(rawHost || '').trim().replace(/^\[|\]$/g, '');
  if (!host) throw new UserError('Add a mail server (SMTP host) under Directories.', 400);
  if (net.isIP(host)) {
    if (classifyAddress(host) === 'blocked') {
      throw new UserError('Folio will not connect to that reserved address as a mail server.', 400);
    }
    return { addresses: [host], servername: undefined, loopback: isLoopbackAddress(host) };
  }
  let addresses;
  try {
    addresses = await dns.promises.lookup(host, { all: true });
  } catch (err) {
    throw new UserError(mailProblem({ code: 'EDNS', message: errorMessage(err) }), 502);
  }
  const v6 = [];
  const v4 = [];
  const seen = new Set();
  for (const entry of addresses) {
    if (classifyAddress(entry.address) === 'blocked' || seen.has(entry.address)) continue;
    seen.add(entry.address);
    if (entry.family === 6) v6.push(entry.address);
    else v4.push(entry.address);
  }
  // Interleave address families so dual-stack hosts always keep IPv4 fallback even with 4+ AAAA records.
  const ordered = [];
  const primary = addresses.find((e) => seen.has(e.address))?.family === 6 ? [v6, v4] : [v4, v6];
  for (let i = 0; ordered.length < 6 && (i < primary[0].length || i < primary[1].length); i++) {
    if (i < primary[0].length) ordered.push(primary[0][i]);
    if (ordered.length < 6 && i < primary[1].length) ordered.push(primary[1][i]);
  }
  if (ordered.length === 0) {
    throw new UserError('Folio will not connect to that reserved address as a mail server.', 400);
  }
  return {
    addresses: ordered,
    servername: host,
    loopback: isLoopbackAddress(host) || ordered.every((addr) => isLoopbackAddress(addr))
  };
}

/**
 * Opens a raw TCP connection to the first reachable vetted IP address before any
 * SMTP commands are sent, enabling safe dual-stack failover with zero risk of
 * duplicate message delivery.
 */
function connectSmtpSocket(addresses, port, totalTimeoutMs) {
  const deadline = Date.now() + totalTimeoutMs;
  const attempt = (idx, lastErr) => {
    if (idx >= addresses.length) {
      const err = lastErr instanceof Error ? lastErr : new Error('Could not connect to SMTP server');
      if (!err.code) err.code = 'ECONNECTION';
      return Promise.reject(err);
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      const err = new Error('Connection timeout');
      err.code = 'ETIMEDOUT';
      return Promise.reject(err);
    }
    const perTry = Math.max(1000, Math.min(remaining, Math.ceil(remaining / (addresses.length - idx))));
    return new Promise((resolve, reject) => {
      const socket = net.createConnection({ host: addresses[idx], port });
      let settled = false;
      const done = (fn, val) => {
        if (settled) return;
        settled = true;
        socket.setTimeout(0);
        fn(val);
      };
      socket.setTimeout(perTry);
      socket.once('connect', () => {
        socket.removeAllListeners('error');
        socket.removeAllListeners('timeout');
        done(resolve, socket);
      });
      socket.once('timeout', () => {
        const err = new Error('Connection timeout');
        err.code = 'ETIMEDOUT';
        socket.destroy();
        done(reject, err);
      });
      socket.once('error', (err) => {
        socket.destroy();
        done(reject, err);
      });
    }).catch((err) => attempt(idx + 1, err));
  };
  return attempt(0, null);
}

/** A mail server's refusal in words that say what to do about it, without echoing arbitrary service banners. */
function mailProblem(err) {
  const detail = errorMessage(err);
  if (err?.code === 'EAUTH') {
    return 'The mail server refused the user name or password. Gmail, Outlook and iCloud want an app password here, not your normal one.';
  }
  if (err?.code === 'EDNS' || /ENOTFOUND|EAI_AGAIN/.test(detail)) {
    return 'There is no mail server by that name. Check the SMTP host.';
  }
  if (err?.code === 'ETLS' || /STARTTLS|TLS|certificate|self-signed/i.test(detail)) {
    return 'Folio could not establish a secure TLS connection to the mail server. Check the SMTP host and port.';
  }
  if (
    err?.code === 'ECONNECTION' ||
    err?.code === 'ECONNREFUSED' ||
    err?.code === 'ECONNRESET' ||
    err?.code === 'ENETUNREACH' ||
    err?.code === 'EHOSTUNREACH' ||
    err?.code === 'EPIPE' ||
    err?.code === 'ETIMEDOUT' ||
    err?.code === 'ESOCKET' ||
    err?.code === 'EPROTOCOL' ||
    /Invalid greeting|Greeting never received/i.test(detail)
  ) {
    return 'Folio could not connect to the mail server. Check the SMTP host and port.';
  }
  const code = typeof err?.responseCode === 'number' && err.responseCode >= 400 && err.responseCode < 600
    ? ` (SMTP ${err.responseCode})`
    : '';
  return `The mail server did not accept the delivery${code}.`;
}

/** Emails one attachment to the Kindle address using pre-SMTP dual-stack TCP failover. */
async function mailToKindle(settings, { subject, text, attachment }) {
  const from = settings.smtpFrom || settings.smtpUser;
  if (!from) {
    throw new UserError('Add the approved sender email under Directories before emailing a Kindle.', 400);
  }
  const port = Number(settings.smtpPort) || 587;
  const secure = port === 465;
  const target = await resolveSmtpTarget(settings.smtpHost);
  // Prevent STARTTLS downgrade when authenticating or using Submission port 587 to a non-loopback host.
  const requireTLS = !secure && !target.loopback && (port === 587 || Boolean(settings.smtpUser || settings.smtpPass));
  const transporter = nodemailer.createTransport({
    host: target.addresses[0],
    servername: target.servername,
    port,
    secure,
    requireTLS,
    getSocket(_opts, callback) {
      connectSmtpSocket(target.addresses, port, 15000).then(
        (connection) => callback(null, { connection, secured: false }),
        (err) => callback(err)
      );
    },
    auth: settings.smtpUser ? { user: settings.smtpUser, pass: settings.smtpPass || '' } : undefined,
    connectionTimeout: 15000,
    greetingTimeout: 15000,
    socketTimeout: 60000
  });
  try {
    await transporter.sendMail({ from, to: settings.kindleEmail, subject, text, attachments: [attachment] });
  } catch (err) {
    throw new UserError(mailProblem(err), 502);
  } finally {
    transporter.close();
  }
  return from;
}

function notSetUp(settings) {
  const missing = [!settings.kindleEmail && 'your Kindle’s email address', !settings.smtpHost && 'a mail server (SMTP host)']
    .filter(Boolean)
    .join(' and ');
  return new UserError(`Not sent: Kindle email isn’t set up yet. Add ${missing} under Directories.`, 409);
}

/** Sends a one-page document down the same road as a book, and says how far it got. */
export async function sendKindleTest() {
  const settings = getSettingsMap();
  if (settings.smtpHost && settings.kindleEmail) {
    const from = await mailToKindle(settings, {
      subject: 'Folio test',
      text: 'A test from your Folio home server.',
      attachment: {
        filename: 'Folio test.txt',
        content: 'It works.\n\nThis page came from your Folio home server. Books you send will arrive the same way. You can delete this one.\n'
      }
    });
    return {
      mode: 'smtp',
      message: `Your mail server accepted it. “Folio test” should be on your Kindle within a few minutes. If it never arrives, add ${from} to the approved senders in your Amazon account (Content & Devices → Preferences → Personal Document Settings).`
    };
  }
  if (!usesCwa(settings)) throw notSetUp(settings);

  const dir = validatedIngestDir(settings);
  try {
    if (!fs.statSync(dir).isDirectory()) throw new Error('not a directory');
    fs.accessSync(dir, fs.constants.W_OK);
  } catch {
    throw new UserError(`Folio cannot write to the Calibre-Web-Automated folder ${dir}.`, 409);
  }
  return {
    mode: 'cwa_ingest',
    message: 'Folio can write to the Calibre-Web-Automated folder, so books will be handed over. No test was sent to the Kindle: that part is set up in Calibre-Web-Automated.'
  };
}

/**
 * Delivers a book's file to the Kindle: by email when SMTP and a Kindle address
 * are configured, otherwise by handing it to Calibre-Web-Automated's ingest
 * folder if that is in use. Throws a UserError when there is nothing to
 * deliver, or no way to deliver it.
 */
export async function deliverBookToKindle(book) {
  const file = resolveBookFile(book);
  if (!file) {
    throw new UserError('There is no EPUB on file for this book yet. Fetch one from Dig Next or upload one first.', 409);
  }
  const settings = getSettingsMap();
  const ext = (path.extname(file) || '.epub').toLowerCase();
  const formatName = ext.slice(1).toUpperCase();

  // Mode 1: direct Send-to-Kindle email
  if (settings.smtpHost && settings.kindleEmail) {
    const size = fs.statSync(file).size;
    if (size > KINDLE_EMAIL_LIMIT_BYTES) {
      throw new UserError(
        `This ${formatName} is ${(size / (1024 * 1024)).toFixed(0)} MB. Amazon accepts at most 50 MB by email.`,
        413
      );
    }
    const filename = `${safeFileBase(book.title)}${ext}`;
    await mailToKindle(settings, {
      subject: `Folio Kindle Delivery — ${book.title}`,
      text: `Delivered from your Folio home server: ${book.title} by ${book.author}.`,
      attachment: { filename, path: file }
    });

    return {
      mode: 'smtp',
      message: `Emailed ${filename} to ${settings.kindleEmail}`
    };
  }

  // Without Calibre-Web-Automated nobody empties the ingest folder, so a copy there would reach no Kindle.
  if (!usesCwa(settings)) throw notSetUp(settings);

  // Mode 2: Calibre-Web-Automated ingest folder (its Kindle fixer and auto-send take over)
  const dest = copyToCwaIngest(file, `${book.title} - ${book.author}`);
  return {
    mode: 'cwa_ingest',
    message: `Copied ${formatName} to Calibre-Web-Automated ingest (${path.basename(dest)})`
  };
}
