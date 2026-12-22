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

/**
 * Delivers a book's file to the Kindle: by email when SMTP and a Kindle address
 * are configured, otherwise by handing it to Calibre-Web-Automated's ingest
 * folder. Throws a UserError when there is nothing to deliver.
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

    const filename = `${safeFileBase(book.title)}${ext}`;
    try {
      await transporter.sendMail({
        from,
        to: settings.kindleEmail,
        subject: `Folio Kindle Delivery — ${book.title}`,
        text: `Delivered from your Folio home server: ${book.title} by ${book.author}.`,
        attachments: [{ filename, path: file }]
      });
    } catch (err) {
      throw new UserError(`The mail server did not accept the delivery: ${errorMessage(err)}`, 502);
    } finally {
      transporter.close();
    }

    return {
      mode: 'smtp',
      message: `Emailed ${filename} to ${settings.kindleEmail}`
    };
  }

  // Mode 2: Calibre-Web-Automated ingest folder (its Kindle fixer and auto-send take over)
  const dest = copyToCwaIngest(file, `${book.title} - ${book.author}`);
  return {
    mode: 'cwa_ingest',
    message: `Copied ${formatName} to Calibre-Web-Automated ingest (${path.basename(dest)})`
  };
}
