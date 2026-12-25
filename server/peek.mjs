// A look inside a book that has not been fetched: its description and its first
// pages. An EPUB keeps its table of contents at the end and its chapters apart,
// so a server that hands out part of a file is asked only for the parts that
// are needed. Everything stays in memory: nothing is written to disk, and
// nothing reaches the shelves.

import { fetchOptionsFor, findInterstitialTarget, parseRequest } from './acquire.mjs';
import { getSettingsMap } from './db.mjs';
import { resolveLocalFile } from './directories.mjs';
import { readEpubOpening } from './epub.mjs';
import { UserError, errorMessage } from './errors.mjs';
import { fetchBuffer } from './net.mjs';

const MB = 1024 * 1024;
/** Most EPUBs are smaller than this, and so take a single request. */
const FIRST_PART = MB;
const PART = MB / 4;
/** More than this is not fetched for a look, whether in one piece or in several. */
const MAX_FETCHED = 40 * MB;
const MAX_PEEK_FILE_BYTES = 200 * MB;
const MAX_INTERSTITIAL_BYTES = 512 * 1024;
const MIN_PART_BYTES = 16 * 1024;
const MAX_REQUESTS = 32;
const MAX_CONCURRENT_PEEKS = 4;
const TIMEOUT_MS = 20000;
const KEEP_MS = 30 * 60 * 1000;
const KEEP_MAX = 30;

const looks = new Map(); // download link -> { at, answer }: a promise, so two askers share one fetch
let activeRemotePeeks = 0;

/** Called whenever directories change so cached peeks do not outlive removed credentials or folders. */
export function clearPeekCache() {
  looks.clear();
}

/** Resolves to what readEpubOpening() finds, and the file's size in bytes. */
export function peekAtBook(raw) {
  const item = parseRequest(raw, getSettingsMap());
  if (item.scheme !== 'http' && item.scheme !== 'local') {
    throw new UserError('This one has no file to look into.', 400);
  }
  const known = looks.get(item.downloadUrl);
  if (known && Date.now() - known.at < KEEP_MS) return known.answer;

  const answer = item.scheme === 'local' ? readEpubOpening(localBook(item)) : lookOnline(item);
  looks.delete(item.downloadUrl);
  looks.set(item.downloadUrl, { at: Date.now(), answer });
  if (looks.size > KEEP_MAX) looks.delete(looks.keys().next().value);
  // A failure is not kept: the next try may well work.
  answer.catch(() => {
    if (looks.get(item.downloadUrl)?.answer === answer) looks.delete(item.downloadUrl);
  });
  return answer;
}

const noPdf = () => new UserError('This version is a PDF. Folio can only look inside an EPUB before fetching it.', 415);

function localBook(item) {
  const file = resolveLocalFile(item.downloadUrl);
  if (/\.pdf$/i.test(file)) throw noPdf();
  return file;
}

async function lookOnline(item) {
  if (activeRemotePeeks >= MAX_CONCURRENT_PEEKS) {
    throw new UserError('Too many previews are loading at once. Try again in a moment.', 503);
  }
  activeRemotePeeks += 1;
  try {
    const deadline = Date.now() + TIMEOUT_MS;
    const options = fetchOptionsFor(item);
    let file = await openRemote(item.downloadUrl, options, deadline);
    if (isPage(file.head)) {
      // The same short "your download has started" page that the fetch queue follows.
      const next = findInterstitialTarget(file.head.subarray(0, MAX_INTERSTITIAL_BYTES).toString('utf8'), file.url);
      if (next) file = await openRemote(next, options, deadline);
    }
    if (file.head.subarray(0, 5).toString('latin1') === '%PDF-') throw noPdf();
    if (isPage(file.head)) throw new UserError('This source shows a web page in place of the book, so there is nothing to look into.', 502);
    return await readEpubOpening(file);
  } finally {
    activeRemotePeeks -= 1;
  }
}

const isPage = (head) => /^\uFEFF?\s*<(!doctype|html|\?xml)/i.test(head.toString('utf8', 0, 200));

/** A file on another server, read a part at a time through the few methods the EPUB reader uses of a file handle. */
class RemoteFile {
  constructor({ url, options, size, head, deadline }) {
    this.url = url;
    this.options = options;
    this.size = size;
    this.head = head;
    this.deadline = deadline;
    this.fetched = head.length;
    this.requests = 1;
    this.parts = [{ start: 0, data: head }];
  }

  async stat() {
    return { isFile: () => true, size: this.size };
  }

  async read(buffer, offset, length, position) {
    if (position >= this.size) return { bytesRead: 0 };
    const has = ({ start, data }) => position >= start && position < start + data.length;
    const part = this.parts.find(has) ?? (await this.fetchPart(position, length));
    const from = position - part.start;
    return { bytesRead: part.data.copy(buffer, offset, from, from + length) };
  }

  async fetchRange(start, end) {
    if (++this.requests > MAX_REQUESTS) {
      throw new UserError('The source required too many small requests to look inside this book.', 502);
    }
    const remainingBytes = MAX_FETCHED - this.fetched;
    if (remainingBytes <= 0) throw tooBig();
    const answer = await request(this.url, this.options, start, end, remainingBytes, this.deadline);
    if (answer.size !== this.size || answer.body.length === 0) {
      throw new UserError('The source stopped sending this book halfway.', 502);
    }
    if (answer.partial && answer.start + answer.body.length < this.size && answer.body.length < MIN_PART_BYTES) {
      throw new UserError('The source sent parts that are too small to read.', 502);
    }
    if (this.fetched + answer.body.length > MAX_FETCHED) throw tooBig();
    this.fetched += answer.body.length;
    const part = { start: answer.start, data: answer.body };
    this.parts.push(part);
    return { answer, part };
  }

  async fetchPart(position, length) {
    const start = Math.floor(position / PART) * PART;
    const end = Math.min(this.size, Math.ceil((position + length) / PART) * PART);
    if (this.fetched + end - start > MAX_FETCHED) throw tooBig();

    let { answer, part } = await this.fetchRange(start, end);
    if (answer.start > position) {
      throw new UserError('The source stopped sending this book halfway.', 502);
    }

    if (answer.start + answer.body.length <= position) {
      const followEnd = Math.min(this.size, position + Math.max(length, PART));
      if (this.fetched + followEnd - position > MAX_FETCHED) throw tooBig();
      ({ answer, part } = await this.fetchRange(position, followEnd));
      if (answer.start > position || answer.start + answer.body.length <= position) {
        throw new UserError('The source stopped sending this book halfway.', 502);
      }
    }
    return part;
  }

  async close() {}
}

const tooBig = () => new UserError('This file is too large to look into before fetching it.', 502);

async function openRemote(url, options, deadline) {
  const answer = await request(url, options, 0, FIRST_PART, MAX_FETCHED, deadline);
  if (answer.start !== 0 || answer.body.length === 0) {
    throw new UserError('The source sent a part of this book that Folio cannot place.', 502);
  }
  if (answer.partial && answer.body.length < answer.size && answer.body.length < MIN_PART_BYTES) {
    throw new UserError('The source sent parts that are too small to read.', 502);
  }
  // Later parts come from where the first one was found, without the detour.
  return new RemoteFile({ url: answer.url, options, size: answer.size, head: answer.body, deadline });
}

/**
 * Bytes start to end (not included) of a file. A server that does not hand out
 * parts sends all of it, which then answers every later question as well.
 */
async function request(url, options, start, end, maxBytes, deadline) {
  const remainingMs = deadline - Date.now();
  if (remainingMs <= 0) {
    throw new UserError('The source took too long to send this book.', 502);
  }
  let answer;
  try {
    answer = await fetchBuffer(url, {
      ...options,
      timeoutMs: remainingMs,
      headers: { Range: `bytes=${start}-${end - 1}`, 'Accept-Encoding': 'identity' },
      maxBytes: Math.max(1, maxBytes)
    });
  } catch (err) {
    const reason = errorMessage(err);
    if (/larger than the/.test(reason)) throw tooBig();
    if (/^HTTP (401|403|404|410|451)$/.test(reason)) {
      throw new UserError(`This copy is not available from the source (${reason}).`, 502);
    }
    throw new UserError(`The source did not send this book: ${reason}`, 502);
  }
  const { status, headers, body } = answer;
  if (status !== 206) return { start: 0, size: body.length, body, url: answer.url, partial: false };
  const range = /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(String(headers['content-range'] || '').trim());
  if (!range) throw new UserError('The source sent a part of this book that Folio cannot place.', 502);
  const rangeStart = Number(range[1]);
  const rangeEnd = Number(range[2]);
  const totalSize = Number(range[3]);
  if (
    !Number.isSafeInteger(rangeStart) ||
    !Number.isSafeInteger(rangeEnd) ||
    !Number.isSafeInteger(totalSize) ||
    totalSize <= 0 ||
    rangeStart > rangeEnd ||
    rangeEnd >= totalSize ||
    body.length !== rangeEnd - rangeStart + 1
  ) {
    throw new UserError('The source sent a part of this book that Folio cannot place.', 502);
  }
  if (totalSize > MAX_PEEK_FILE_BYTES) throw tooBig();
  return { start: rangeStart, size: totalSize, body, url: answer.url, partial: true };
}
