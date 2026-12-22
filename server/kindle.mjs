import fs from 'node:fs';
import path from 'node:path';
import nodemailer from 'nodemailer';
import { CWA_INGEST_DIR, getSettingsMap } from './db.mjs';

export function copyToCwaIngest(epubPath, safeBaseName) {
  if (!epubPath || !fs.existsSync(epubPath)) {
    throw new Error('No local EPUB file is attached to this book yet. Fetch or upload an EPUB first.');
  }
  const settings = getSettingsMap();
  const targetDir = settings.cwaIngestDir || CWA_INGEST_DIR;
  fs.mkdirSync(targetDir, { recursive: true });
  const ext = path.extname(epubPath) || '.epub';
  const cleanName = `${safeBaseName.replace(/[^a-zA-Z0-9._ -]/g, '').trim() || 'book'}${ext}`;
  const dest = path.join(targetDir, cleanName);
  fs.copyFileSync(epubPath, dest);
  return dest;
}

export async function deliverBookToKindle(book) {
  const settings = getSettingsMap();
  const hasFile = Boolean(book.epub_path && fs.existsSync(book.epub_path));

  // Mode 1: Direct SMTP Send-to-Kindle (when SMTP + Kindle email are configured)
  if (settings.smtpHost && settings.kindleEmail) {
    if (!hasFile) {
      throw new Error('Book has no local EPUB yet—fetch an EPUB from Dig Next or upload one first.');
    }
    const transporter = nodemailer.createTransport({
      host: settings.smtpHost,
      port: Number(settings.smtpPort || 587),
      secure: Number(settings.smtpPort) === 465,
      auth: settings.smtpUser
        ? { user: settings.smtpUser, pass: settings.smtpPass || '' }
        : undefined
    });

    const filename = `${book.title.replace(/[^a-zA-Z0-9._ -]/g, '').trim() || 'book'}.epub`;
    await transporter.sendMail({
      from: settings.smtpFrom || settings.smtpUser,
      to: settings.kindleEmail,
      subject: `Folio Kindle Delivery — ${book.title}`,
      text: `Delivered from your Folio home server: ${book.title} by ${book.author}.`,
      attachments: [{ filename, path: book.epub_path }]
    });

    return {
      mode: 'smtp',
      message: `Emailed ${filename} to ${settings.kindleEmail}`
    };
  }

  // Mode 2: Calibre-Web-Automated Ingest Folder (hand off to CWA's Kindle fixer + auto-send)
  if (hasFile) {
    const dest = copyToCwaIngest(book.epub_path, `${book.title} - ${book.author}`);
    return {
      mode: 'cwa_ingest',
      message: `Copied EPUB to Calibre-Web-Automated ingest (${path.basename(dest)})`
    };
  }

  // Seeded/catalog book without local EPUB file yet
  return {
    mode: 'queued_metadata',
    message: 'Marked for Kindle sync. Configure SMTP or Calibre-Web-Automated in Directories & Settings to deliver local EPUBs automatically.'
  };
}
