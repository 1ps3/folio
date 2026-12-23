import fs from 'node:fs';
import path from 'node:path';
import nodemailer from 'nodemailer';
import { effectiveCwaIngestDir, getSettingsMap, resolveBookFile } from './db.mjs';
import { UserError, errorMessage } from './errors.mjs';

/** Amazon rejects Send-to-Kindle email attachments above 50 MB. */
const KINDLE_EMAIL_LIMIT_BYTES = 50 * 1024 * 1024;

/** A file name that is safe on any filesystem and still readable, accents included. */
export function safeFileBase(text) {
  const clean = String(text ?? '')
    .replace(/[^\p{L}\p{N}._ -]/gu, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120)
    .replace(/[. ]+$/, '');
  return clean || 'book';
}

export function copyToCwaIngest(filePath, baseName) {
  if (!filePath || !fs.existsSync(filePath)) {
    throw new UserError('There is no EPUB on file for this book yet. Fetch one from Dig Next or upload one first.', 409);
  }
  const targetDir = effectiveCwaIngestDir();
  fs.mkdirSync(targetDir, { recursive: true });
  const ext = path.extname(filePath) || '.epub';
  const dest = path.join(targetDir, `${safeFileBase(baseName)}${ext}`);
  fs.copyFileSync(filePath, dest);
  return dest;
}

/** True when someone pointed Folio at Calibre-Web-Automated: docker-compose.yml does, or the setting under Directories. */
function usesCwa(settings) {
  return Boolean(process.env.CWA_INGEST_DIR || (settings.cwaIngestDir || '').trim());
}

/** A mail server's refusal in words that say what to do about it. */
function mailProblem(err) {
  const detail = errorMessage(err);
  if (err?.code === 'EAUTH') {
    return `The mail server refused the user name or password. Gmail, Outlook and iCloud want an app password here, not your normal one. (${detail})`;
  }
  if (err?.code === 'EDNS' || /ENOTFOUND|EAI_AGAIN/.test(detail)) return `There is no mail server by that name. Check the SMTP host. (${detail})`;
  if (err?.code === 'ECONNECTION' || err?.code === 'ETIMEDOUT' || err?.code === 'ESOCKET') {
    return `Folio could not connect to the mail server. Check the SMTP host and port. (${detail})`;
  }
  return `The mail server did not accept the delivery: ${detail}`;
}

/** Emails one attachment to the Kindle address. */
async function mailToKindle(settings, { subject, text, attachment }) {
  const from = settings.smtpFrom || settings.smtpUser;
  if (!from) {
    throw new UserError('Add the approved sender email under Directories before emailing a Kindle.', 400);
  }
  const port = Number(settings.smtpPort) || 587;
  const transporter = nodemailer.createTransport({
    host: settings.smtpHost,
    port,
    secure: port === 465,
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

  const dir = effectiveCwaIngestDir(settings);
  try {
    fs.mkdirSync(dir, { recursive: true });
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
