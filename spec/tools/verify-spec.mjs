import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const text = value => typeof value === 'string' && value.trim().length > 0;

function load(file) {
  try {
    return JSON.parse(readFileSync(join(root, 'spec', file), 'utf8'));
  } catch (error) {
    throw new Error(`${file}: ${error.message}`);
  }
}

function uniqueIds(rows, label) {
  assert(Array.isArray(rows) && rows.length, `Missing ${label}`);
  const ids = new Set(rows.map(row => row.id));
  assert(ids.size === rows.length && [...ids].every(text), `Invalid or duplicate ${label} ID`);
  return ids;
}

function checkCovers() {
  const { covers } = load('assets/covers.manifest.json');
  const ids = uniqueIds(covers, 'cover');
  assert.equal(ids.size, 12, 'Expected 12 classic covers');
  const files = readdirSync(join(root, 'public/covers')).filter(name => /\.jpg$/i.test(name));
  assert.deepEqual(covers.map(c => c.filename).sort(), files.sort(), 'Cover inventory drift');
  for (const cover of covers) {
    assert.equal(cover.filename, `${cover.id}.jpg`);
    assert.equal(cover.path, `public/covers/${cover.filename}`);
    const bytes = readFileSync(join(root, cover.path));
    assert.equal(cover.bytes, bytes.length, `${cover.filename}: byte size drift`);
    assert.equal(cover.sha256, createHash('sha256').update(bytes).digest('hex'), `${cover.filename}: SHA-256 drift`);
  }
  return ids;
}

function checkReading({ id, reading_status, reading_progress }) {
  assert(['unread', 'reading', 'finished'].includes(reading_status), `${id}: invalid reading_status`);
  assert(Number.isInteger(reading_progress) && reading_progress >= 0 && reading_progress <= 100, `${id}: invalid progress`);
}

function checkFixtures(covers) {
  const { books } = load('fixtures/demo-library.json');
  const bookIds = uniqueIds(books, 'book');
  for (const id of ['bk-dracula', 'bk-montecristo', 'bk-doriangray']) {
    assert(bookIds.has(id), `Missing demo book ${id}`);
  }
  for (const book of books) {
    checkReading(book);
    assert(text(book.title) && text(book.author), `${book.id}: missing title or author`);
    assert(covers.has(book.cover_id) && book.id === 'bk-' + book.cover_id, `${book.id}: invalid cover`);
  }
  assert.equal(books.find(b => b.id === 'bk-dracula')?.reading_progress, 82, 'Dracula must be at 82%');

  const { scenarios } = load('fixtures/reading-states.json');
  const ids = uniqueIds(scenarios, 'reading scenario');
  for (const id of ['reading.unavailable.inProgress', 'reading.readable.inProgress', 'reading.readable.notStarted', 'reading.finished']) {
    assert(ids.has(id), `Missing ${id}`);
  }
  for (const row of scenarios) {
    checkReading(row);
    assert.equal(typeof row.readable, 'boolean', row.id);
    const resume = row.reading_progress > 0 && row.reading_status !== 'finished';
    assert.equal(row.expected, !row.readable ? 'find' : resume ? 'continue' : 'read', row.id);
  }
  return scenarios.length;
}

function checkPoll(poll, viewer, status) {
  assert(poll && [poll.id, poll.club_id, poll.title].every(text), 'Missing poll identity');
  assert.equal(poll.status, status, `${poll.id}: expected ${status} poll`);
  assert.equal(poll.is_closed, status === 'closed', `${poll.id}: inconsistent is_closed`);
  assert(text(poll.created_at) && Number.isFinite(Date.parse(poll.created_at)), 'Invalid created_at');
  assert(poll.closes_at === null || (text(poll.closes_at) && Date.parse(poll.closes_at) > Date.parse(poll.created_at)), 'Invalid closes_at');
  const ids = uniqueIds(poll.options, 'poll option');
  assert(poll.my_vote_option_id === null || ids.has(poll.my_vote_option_id), 'Unknown vote');
  const voters = new Set();
  for (const option of poll.options) {
    assert([option.title, option.author, option.cover_url].every(text), `${option.id}: incomplete option`);
    assert(Array.isArray(option.voter_ids), 'Expected voter_ids');
    assert.equal(option.vote_count, option.voter_ids.length, `${option.id}: vote_count`);
    for (const voter of option.voter_ids) {
      assert(text(voter) && !voters.has(voter), `Invalid or duplicate voter: ${voter}`);
      voters.add(voter);
    }
    assert.equal(option.voted_by_me, option.voter_ids.includes(viewer), `${option.id}: voted_by_me`);
    assert.equal(option.voted_by_me, option.id === poll.my_vote_option_id, 'Inconsistent my_vote_option_id');
  }
  return ids;
}

function checkClubs() {
  const { viewer_id, poll_status, polls, options, vote, close, promote, sse } = load('api/clubs-poll-contract.json');
  assert(text(viewer_id), 'Missing viewer_id');
  assert.deepEqual(poll_status, ['open', 'closed']);
  assert.equal(polls.path, '/api/clubs/:id/polls');
  assert.equal(options.path, '/api/clubs/:id/polls/:pollId/options');
  assert.equal(vote.path, '/api/clubs/:id/polls/:pollId/vote');
  assert.equal(close.path, '/api/clubs/:id/polls/:pollId/close');
  assert.equal(promote.path, '/api/clubs/:id/polls/:pollId/promote');
  assert.equal(vote.DELETE.idempotent, true);
  assert.equal(vote.POST.idempotent, false);
  for (const method of [options.POST, vote.DELETE, vote.POST, close.POST]) {
    assert(text(method.responses[409]?.error), 'Missing closed poll error');
  }

  const created = polls.POST.responses[201];
  const initialIds = checkPoll(created, viewer_id, 'open');
  assert.equal(created.title, polls.POST.body.title);
  const listed = polls.GET.responses[200];
  assert(uniqueIds(listed, 'listed poll').has(created.id), 'Created poll missing from list');
  for (const poll of listed) {
    assert(poll_status.includes(poll.status), 'Unknown poll status');
    checkPoll(poll, viewer_id, poll.status);
    assert.equal(poll.club_id, created.club_id);
  }

  const nominated = options.POST.responses[201];
  const nominatedIds = checkPoll(nominated, viewer_id, 'open');
  assert(initialIds.isSubsetOf(nominatedIds), 'Nomination dropped an existing option');
  const added = nominated.options.filter(option => !initialIds.has(option.id));
  assert.equal(added.length, 1, 'Expected one nomination');
  assert.equal(added[0].title, options.POST.body.title, 'Nomination title mismatch');
  assert.equal(added[0].vote_count, 0, 'New nomination already has votes');

  const voted = vote.POST.responses[200];
  const cleared = vote.DELETE.responses[200];
  const ids = checkPoll(voted, viewer_id, 'open');
  checkPoll(cleared, viewer_id, 'open');
  assert.deepEqual(nominatedIds, ids, 'Vote changed the nominated options');
  assert(ids.has(voted.my_vote_option_id), 'POST example must select an option');
  assert.equal(cleared.my_vote_option_id, null, 'DELETE must clear the vote');
  const effects = new Set();
  for (const { before, body: { option_id }, after } of vote.POST.cases) {
    assert([before, option_id].every(id => id === null || ids.has(id)), 'Unknown option in POST case');
    assert.equal(after, before === option_id ? null : option_id, 'Invalid POST transition');
    effects.add(option_id === null ? 'clear' : before === option_id ? 'toggle' : before === null ? 'vote' : 'switch');
  }
  assert.deepEqual(effects, new Set(['vote', 'switch', 'toggle', 'clear']));

  const closed = close.POST.responses[200];
  const { poll, club } = promote.POST.responses[200];
  checkPoll(closed, viewer_id, 'closed');
  checkPoll(poll, viewer_id, 'closed');
  assert.equal(club?.id, poll.club_id, 'Promotion club mismatch');
  assert(text(club.name), 'Missing promoted club name');
  const winner = poll.options.find(option => option.id === promote.POST.body.option_id);
  assert(winner, 'Unknown promoted option');
  assert.equal(club.current_book_title, winner.title, 'Promotion book mismatch');
  for (const updated of [nominated, voted, cleared, closed, poll]) {
    assert.equal(updated.club_id, created.club_id, 'Changed club ID');
    assert.equal(updated.id, created.id, 'Changed poll ID');
  }

  assert.equal(sse.path, '/api/clubs/:id/events');
  const events = ['poll_updated', 'message_created', 'thread_created', 'pick_updated', 'member_updated', 'copy_updated', 'club_updated'];
  assert.deepEqual(sse.events.map(row => row.event).sort(), events.sort(), 'SSE event drift');
  for (const { event, data } of sse.events) {
    assert.equal(data.type, event);
    assert.equal(data.club_id, voted.club_id, event);
    for (const field of ['body', 'quote_text', 'quote_chapter']) {
      assert(!Object.hasOwn(data, field), `${event}: spoiler content in SSE notification`);
    }
    if (event === 'poll_updated') assert.equal(data.poll_id, voted.id);
  }
}

function checkMatrix() {
  // JSON flow style is a YAML 1.2 subset, so this registry needs no parser dependency.
  const { version, platforms, rules } = load('PARITY_MATRIX.yaml');
  assert(Number.isInteger(version) && version > 0);
  assert.deepEqual(platforms, ['web', 'macos', 'ios', 'android', 'hub']);
  for (const id of ['reading.primary-action', 'clubs.poll.unvote', 'page.header-rhythm', 'controls.dropdowns',
    'sheets.actions', 'auth.provider-parity', 'books.3d-and-covers']) {
    assert(text(rules[id]?.check), `Missing check for ${id}`);
    for (const platform of platforms) {
      const cell = rules[id][platform];
      assert(text(cell) || (platform === 'hub' && cell === null), `${id}: missing ${platform}`);
    }
  }
}

try {
  const covers = checkCovers();
  const count = checkFixtures(covers);
  checkClubs();
  checkMatrix();
  console.log(`Verified ${covers.size} covers, demo library, ${count} reading scenarios, polls, SSE and parity matrix.`);
} catch (error) {
  console.error(`Spec verification failed: ${error.message}`);
  process.exitCode = 1;
}
