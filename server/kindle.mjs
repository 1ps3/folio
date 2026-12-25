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
  if (targetDir !== CWA_INGEST_DIR) {
    validateServerDirPath(targetDir, 'cwa_ingest');
    let realTarget;
    try {
      realTarget = fs.realpathSync(targetDir);
    } catch {
      throw new UserError(`Folio cannot write to the Calibre-Web-Automated folder ${targetDir}.`, 409);
    }
    validateServerDirPath(realTarget, 'cwa_ingest');
    return realTarget;
  }
  return targetDir;
}

export function copyToCwaIngest(filePath, baseName) {
  if (!filePath || !fs.existsSync(filePath)) {
    throw new UserError('There is no EPUB on file for this book yet. Fetch one from Dig Next or upload one first.', 409);
  }
  const targetDir = validatedIngestDir();
  if (targetDir === CWA_INGEST_DIR) {
    fs.mkdirSync(targetDir, { recursive: true });
  } else {
    let isDir = false;
    try {
      isDir = fs.statSync(targetDir).isDirectory();
    } catch {
      isDir = false;
    }
    if (!isDir) {
      throw new UserError(`Folio cannot write to the Calibre-Web-Automated folder ${targetDir}.`, 409);
    }
  }
  const ext = path.extname(filePath) || '.epub';
  const dest = path.join(targetDir, `${safeFileBase(baseName)}${ext}`);
  fs.copyFileSync(filePath, dest);
  return dest;
}

/** True when someone pointed Folio at Calibre-Web-Automated: docker-compose.yml does, or the setting under Directories. */
export function usesCwa(settings) {
  return Boolean(process.env.CWA_INGEST_DIR || (settings.cwaIngestDir || '').trim());
}

/** True when an address refers strictly to this machine's loopback interface. */
function isLoopbackAddress(address) {
  const clean = String(address || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (clean === 'localhost' || clean === '::1') return true;
  if (clean.startsWith('127.') && net.isIP(clean) === 4) return true;
  if (clean.startsWith('::ffff:127.')) return true;
  return false;
}

/** Resolves an SMTP host and rejects NEVER-reachable addresses while keeping dual-stack failover addresses. */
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
  const allowed = [];
  for (const entry of addresses) {
    if (classifyAddress(entry.address) !== 'blocked' && !allowed.includes(entry.address)) {
      allowed.push(entry.address);
    }
  }
  if (allowed.length === 0) {
    throw new UserError('Folio will not connect to that reserved address as a mail server.', 400);
  }
  return {
    addresses: allowed.slice(0, 4),
    servername: host,
    loopback: isLoopbackAddress(host) || allowed.every((addr) => isLoopbackAddress(addr))
  };
}

const CONNECT_RETRY_CODES = new Set(['ECONNECTION', 'ETIMEDOUT', 'ESOCKET', 'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH']);

function isConnectionStageFailure(err) {
  if (!err || typeof err.responseCode === 'number') return false;
  return CONNECT_RETRY_CODES.has(err.code) || CONNECT_RETRY_CODES.has(err.errno);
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

/** Emails one attachment to the Kindle address, failing over across vetted dual-stack addresses on connection errors. */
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

  let lastErr;
  for (let i = 0; i < target.addresses.length; i++) {
    const transporter = nodemailer.createTransport({
      host: target.addresses[i],
      servername: target.servername,
      port,
      secure,
      requireTLS,
      auth: settings.smtpUser ? { user: settings.smtpUser, pass: settings.smtpPass || '' } : undefined,
      connectionTimeout: 15000,
      greetingTimeout: 15000,
      socketTimeout: 60000
    });
    try {
      await transporter.sendMail({ from, to: settings.kindleEmail, subject, text, attachments: [attachment] });
      return from;
    } catch (err) {
      lastErr = err;
      if (i + 1 < target.addresses.length && isConnectionStageFailure(err)) continue;
      break;
    } finally {
      transporter.close();
    }
  }
  throw new UserError(mailProblem(lastErr), 502);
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
