import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Script } from 'node:vm';

const root = join(import.meta.dirname, '..');
const fixture = file => JSON.parse(readFileSync(join(root, 'spec', file), 'utf8'));
const run = (file, ...args) => spawnSync(process.execPath, [file, ...args], { encoding: 'utf8', cwd: tmpdir() });

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'folio-spec-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}

test('the verifier checks the 12 bundled covers and contracts from any working directory', () => {
  const result = run(join(root, 'spec/tools/verify-spec.mjs'));
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /12 covers/);
  assert.match(result.stdout, /folio\.shelf\.v1/);
});

function verifierSandbox(t) {
  const dir = temp(t);
  for (const path of ['spec', 'public/covers']) cpSync(join(root, path), join(dir, path), { recursive: true });
  const verify = pattern => {
    const result = run(join(dir, 'spec/tools/verify-spec.mjs'));
    assert.equal(result.status, pattern ? 1 : 0, result.stderr);
    if (pattern) assert.match(result.stderr, pattern);
  };
  return { dir, verify };
}

test('the verifier rejects same-size cover drift, truncation and invalid fixture references', t => {
  const { dir, verify } = verifierSandbox(t);
  const file = join(dir, 'public/covers/dracula.jpg');
  const original = readFileSync(file);
  const edited = Buffer.from(original);
  edited[0] ^= 1;
  writeFileSync(file, edited);
  verify(/dracula.jpg: SHA-256/);
  writeFileSync(file, original.subarray(1));
  verify(/dracula.jpg: byte size/);
  writeFileSync(file, original);

  const demo = fixture('fixtures/demo-library.json');
  demo.books[0].cover_id = 'missing';
  writeFileSync(join(dir, 'spec/fixtures/demo-library.json'), JSON.stringify(demo));
  verify(/invalid cover/);
});

const shelfFile = 'shelf/example-shelf.folio-shelf.json';

function shelfSandbox(t) {
  const { dir, verify } = verifierSandbox(t);
  return (edit, error) => {
    const shelf = fixture(shelfFile);
    edit(shelf);
    writeFileSync(join(dir, 'spec', shelfFile), JSON.stringify(shelf));
    verify(error);
  };
}

test('the portable shelf demonstrates both displays, bundled and missing art, and private notes off', () => {
  const { schema, design, slots } = fixture(shelfFile);
  assert.equal(schema, 'folio.shelf.v1');
  assert.deepEqual(new Set(design.stickers.map(s => s.target)), new Set(['wall', 'fascia']));
  assert.deepEqual(new Set(slots.map(s => s.display)), new Set(['spine', 'face']));
  assert(slots.some(s => s.cover_url === '/covers/dracula.jpg' && s.display === 'face'));
  assert(slots.some(s => s.cover_url === ''));
  assert(slots.every(s => (s.marginalia ?? '') === ''));
  const { $defs } = fixture('shelf/folio-shelf-v1.schema.json');
  const defaults = Object.entries($defs.design.properties).filter(([, p]) => 'default' in p);
  assert.deepEqual(Object.fromEntries(defaults.map(([key, p]) => [key, p.default])), {
    finish: 'obsidian', lighting: 'gallery', light_intensity: 0.65, density: 'standard',
    decor: true, leaning: true, stickers: []
  });
  assert.equal($defs.slot.properties.marginalia.default, '');
});

test('shelves allow empty themes, inherited tints and inclusive limits in Unicode code points', t => {
  const check = shelfSandbox(t);
  check(s => {
    s.slots = [];
    s.room = '';
    s.design.stickers = [];
    s.design.engraving = null;
    s.design.shelf_color = null;
    s.design.light_color = null;
    delete s.design.wall_color;
  });
  check(s => {
    s.design.engraving.text = '🌙'.repeat(80);
    s.design.stickers = Array.from({ length: 40 }, (_, i) => ({
      id: String(i), kind: 'badge', label: '🌹'.repeat(24), x: 0, y: 1, rotation_deg: -30, scale: 1.6, target: 'wall'
    }));
    const slot = s.slots[0];
    delete slot.marginalia;
    s.slots = Array(2000).fill(slot);
    s.slots[0] = { ...slot, pages: 1, lean_deg: -3.5, cover_url: 'https://covers.openlibrary.org/b/id/1-L.jpg' };
    s.slots[1999] = { ...slot, pages: 20000, lean_deg: 3.5, marginalia: 'a'.repeat(4000) };
  });
});

test('the verifier caps shelf files at 5 MiB of UTF-8 before parsing', t => {
  const { dir, verify } = verifierSandbox(t);
  const file = join(dir, 'spec', shelfFile);
  const bytes = Buffer.alloc(5 * 1024 * 1024, ' ');
  bytes.write(JSON.stringify({ ...fixture(shelfFile), name: '🌙' }));
  writeFileSync(file, bytes);
  verify();
  writeFileSync(file, Buffer.concat([bytes, Buffer.from(' ')]));
  verify(/exceeds 5242880 bytes/);
  writeFileSync(file, Buffer.from([0xff]));
  verify(/utf-8/i);
});

test('the verifier rejects invalid shelf designs, engravings and sticker geometry', t => {
  const check = shelfSandbox(t);
  check(s => { s.schema = 'folio.shelf.v2'; }, /expected folio\.shelf\.v1/);
  check(s => { s.name = ''; }, /name: invalid length/);
  check(s => { s.design.light_color = '#fff'; }, /light_color: invalid format/);
  check(s => { s.design.light_intensity = 1.1; }, /light_intensity: expected/);
  check(s => { s.design.engraving.text = 'a'.repeat(81); }, /engraving\.text: invalid length/);
  check(s => { s.design.engraving.style = 'paint'; }, /engraving\.style: unknown/);
  check(s => { s.design.stickers = Array(41).fill(s.design.stickers[0]); }, /stickers: maximum 40/);
  check(s => { s.design.stickers[1].id = s.design.stickers[0].id; }, /duplicate sticker ID/);
  for (const [key, value] of Object.entries({ x: -0.01, y: 1.01, scale: 0.5, rotation_deg: 31, label: 'a'.repeat(25) })) {
    check(s => { s.design.stickers[1][key] = value; }, new RegExp(`stickers\\[1\\]\\.${key}:`));
  }
});

test('the verifier rejects excess slots, private fields, invalid colours and out-of-range book data', t => {
  const check = shelfSandbox(t);
  check(s => { s.slots = Array(2001).fill(s.slots[0]); }, /slots: maximum 2000/);
  check(s => { s.slots[0].borrower = 'private'; }, /borrower: unexpected field/);
  check(s => { delete s.slots[0].display; }, /display: missing field/);
  const invalid = {
    title: ' ', author: 'a'.repeat(201), isbn: '0'.repeat(21), pages: 20001, spine_color: '#11223344',
    spine_dark: '#xy1234', lean_deg: -3.51, display: 'stack', marginalia: 'a'.repeat(4001)
  };
  for (const [key, value] of Object.entries(invalid)) {
    check(s => { s.slots[0][key] = value; }, new RegExp(`slots\\[0\\]\\.${key}:`));
  }
  check(s => { s.slots[0].pages = 1.5; }, /pages: expected integer/);
});

test('the verifier rejects drift in the shelf schema even for a cover absent from the example', t => {
  const { dir, verify } = verifierSandbox(t);
  const file = 'shelf/folio-shelf-v1.schema.json';
  const schema = fixture(file);
  schema.$defs.slot.properties.cover_url.anyOf[0].enum.push('/covers/unlisted.jpg');
  writeFileSync(join(dir, 'spec', file), JSON.stringify(schema));
  verify(/Shelf cover manifest drift/);
});

test('the verifier rejects non-manifest paths and unsafe remote artwork without making requests', t => {
  const check = shelfSandbox(t);
  for (const url of [
    '/covers/missing.jpg', '/data/covers/private.jpg', 'http://example.org/a.jpg', 'https://user:pass@example.org/a.jpg',
    'https://localhost/a.jpg', 'https://host.internal/a.jpg', 'https://127.0.0.1/a.jpg', 'https://[::1]/a.jpg',
    'https://-host.example.org/a.jpg', 'https://example.org/a\u0000.jpg',
    'https://example.org/%2e%2e/a.jpg', 'https://example.org/a.jpg?token=private', 'https://example.org/' + 'a'.repeat(2000)
  ]) {
    check(s => { s.slots[0].cover_url = url; }, /cover_url: (unknown or unsafe cover|invalid length)/);
  }
});

test('reading actions respect availability first, then progress and finished status', () => {
  const { scenarios } = fixture('fixtures/reading-states.json');
  const byId = Object.fromEntries(scenarios.map(s => [s.id, s.expected]));
  assert.equal(byId['reading.unavailable.inProgress'], 'find');
  assert.equal(byId['reading.readable.inProgress'], 'continue');
  assert.equal(byId['reading.readable.notStarted'], 'read');
  assert.equal(byId['reading.finished'], 'read');
  for (const row of scenarios) {
    let action = 'read';
    if (!row.readable) action = 'find';
    else if (row.reading_status !== 'finished' && row.reading_progress > 0) action = 'continue';
    assert.equal(row.expected, action, row.id);
  }
});

test('POST options returns the full open poll with the new book and existing votes intact', () => {
  const { polls, options } = fixture('api/clubs-poll-contract.json');
  assert.equal(polls.path, '/api/clubs/:id/polls');
  const created = polls.POST.responses[201];
  const [listed] = polls.GET.responses[200];
  assert.equal(listed.id, created.id);
  assert.equal(listed.club_id, created.club_id);
  assert.equal(listed.options[0].id, created.options[0].id);
  assert.equal(created.options[0].vote_count, 0);

  assert.equal(options.path, '/api/clubs/:id/polls/:pollId/options');
  assert.match(options.POST.responses[409].error, /closed|no longer open/i);
  const updated = options.POST.responses[201];
  assert.equal(updated.status, 'open');
  assert.equal(updated.is_closed, false);
  const added = updated.options.at(-1);
  assert.deepEqual(updated, { ...listed, options: [...listed.options, added] });
  const { title, author, cover_url } = added;
  assert.deepEqual({ title, author, cover_url }, options.POST.body);
  assert.equal(added.vote_count, 0);
  assert.deepEqual(added.voter_ids, []);
  assert.equal(added.voted_by_me, false);
});

test('DELETE clears only my vote, is safe to repeat and shares the closed-poll conflict with POST', () => {
  const { vote, viewer_id } = fixture('api/clubs-poll-contract.json');
  assert.equal(vote.path, '/api/clubs/:id/polls/:pollId/vote');
  assert.equal(vote.DELETE.idempotent, true);
  assert.equal(vote.POST.idempotent, false);
  assert.deepEqual(vote.POST.responses[409], vote.DELETE.responses[409]);
  const voted = vote.POST.responses[200];
  const cleared = vote.DELETE.responses[200];
  const unvote = poll => ({
    ...poll,
    my_vote_option_id: null,
    options: poll.options.map(option => {
      const voter_ids = option.voter_ids.filter(id => id !== viewer_id);
      return { ...option, voter_ids, vote_count: voter_ids.length, voted_by_me: false };
    })
  });
  assert.deepEqual(unvote(voted), cleared);
  assert.deepEqual(unvote(cleared), cleared);
  const toggle = vote.POST.cases.find(c => c.before === voted.my_vote_option_id && c.body.option_id === c.before);
  assert.equal(toggle?.after, null);
  assert.equal(vote.POST.cases.find(c => c.body.option_id === null)?.after, null);
});

test('close preserves votes and promote returns the closed poll and its updated club', () => {
  const { vote, close, promote } = fixture('api/clubs-poll-contract.json');
  assert.equal(close.path, '/api/clubs/:id/polls/:pollId/close');
  const closed = close.POST.responses[200];
  assert.deepEqual(closed, { ...vote.POST.responses[200], status: 'closed', is_closed: true });

  assert.equal(promote.path, '/api/clubs/:id/polls/:pollId/promote');
  const { poll, club } = promote.POST.responses[200];
  assert.deepEqual(poll, closed);
  assert.equal(club.id, poll.club_id);
  assert.match(club.name, /\S/);
  const winner = poll.options.find(option => option.id === promote.POST.body.option_id);
  assert.equal(club.current_book_title, winner.title);
  assert.equal(club.current_book_author, winner.author);
  assert.equal(club.current_book_cover_url, winner.cover_url);
});

test('the verifier rejects partial nominations, invalid poll states and mismatched promotions', t => {
  const { dir, verify } = verifierSandbox(t);
  const rejects = (mutate, pattern) => {
    const contract = fixture('api/clubs-poll-contract.json');
    mutate(contract.options.POST.responses, contract.promote.POST.responses[200]);
    writeFileSync(join(dir, 'spec/api/clubs-poll-contract.json'), JSON.stringify(contract));
    verify(pattern);
  };
  rejects(res => { res[201] = res[201].options.at(-1); }, /Missing poll identity/);
  rejects(res => { res[201].status = 'closed'; }, /expected open poll/);
  rejects(res => { delete res[409]; }, /Missing closed poll error/);
  rejects((_, res) => { delete res.poll; }, /Missing poll identity/);
  rejects((_, res) => { res.poll.status = 'open'; }, /expected closed poll/);
  rejects((_, res) => { res.poll.is_closed = false; }, /inconsistent is_closed/);
  rejects((_, res) => { res.club.id = 'other-club'; }, /Promotion club mismatch/);
  rejects((_, res) => { res.club.current_book_title = 'Other book'; }, /Promotion book mismatch/);
});

test('SSE names match the JSON envelope and keep spoilers out of notifications', () => {
  const { vote, sse } = fixture('api/clubs-poll-contract.json');
  const names = ['poll_updated', 'message_created', 'thread_created', 'pick_updated', 'member_updated', 'copy_updated', 'club_updated'];
  assert.deepEqual(sse.events.map(e => e.event).sort(), names.sort());
  for (const { event, data } of sse.events) {
    assert.equal(data.type, event);
    assert.equal(data.club_id, vote.POST.responses[200].club_id);
    for (const key of ['body', 'quote_text', 'quote_chapter']) assert(!Object.hasOwn(data, key));
  }
});

function board(dir, ...args) {
  const output = join(dir, 'out', 'review.html');
  const result = run(join(root, 'spec/tools/contact-sheet.mjs'), '--input', dir, '--output', output, ...args);
  assert.equal(result.status, 0, result.stderr);
  return readFileSync(output, 'utf8');
}

test('the offline board escapes labels, embeds images and flags missing and stale platforms', t => {
  const dir = temp(t);
  mkdirSync(join(dir, 'web'));
  const image = readFileSync(join(root, 'public/covers/dracula.jpg'));
  writeFileSync(join(dir, 'web/read.jpg'), image);
  writeFileSync(join(dir, 'web/metadata.json'), JSON.stringify({ commit: 'abc123', spec: 1 }));
  writeFileSync(join(dir, 'scenarios.json'), JSON.stringify({
    commit: 'def456', spec: 2, scenarios: [{ id: 'read', title: 'Read <script> & zoom' }, 'missing']
  }));
  const html = board(dir);
  assert.match(html, /^<!doctype html>[\s\S]*<\/html>\s*$/);
  assert.equal(html.match(/<th scope="col">/g).length, 4);
  assert.equal(html.match(/<td>/g).length, 8);
  assert.match(html, /Web[\s\S]*macOS[\s\S]*iOS[\s\S]*Android/);
  assert.match(html, /Read &lt;script&gt; &amp; zoom/);
  assert.match(html, /Commit def456 · Spec 2/);
  assert.match(html, /abc123 · spec 1/);
  assert.match(html, /badge stale">Stale/);
  assert.match(html, /badge missing">Missing/);
  assert(html.includes('data:image/jpeg;base64,' + image.toString('base64')));
  assert.doesNotMatch(html, /(?:src|href)="(?:https?:|file:|\/)/);
  assert.match(html, /<dialog aria-labelledby="caption">/);
  assert.match(html, /id="filter"/);
  new Script(html.match(/<script>([\s\S]*?)<\/script>/)[1]);
});

test('discovery and the review filter distinguish matching and changed captures without updating baselines', t => {
  const dir = temp(t);
  const current = join(root, 'public/covers/dracula.jpg');
  for (const platform of ['web', 'macos', 'ios', 'android']) {
    mkdirSync(join(dir, platform));
    for (const name of ['first.jpg', 'second.jpg']) cpSync(current, join(dir, platform, name));
  }
  const baseline = join(dir, 'baseline/web');
  mkdirSync(baseline, { recursive: true });
  cpSync(current, join(baseline, 'first.jpg'));
  const previous = readFileSync(join(root, 'public/covers/gatsby.jpg'));
  writeFileSync(join(baseline, 'second.jpg'), previous);
  const html = board(dir);
  assert.deepEqual([...html.matchAll(/<tbody data-review="(\w+)">/g)].map(m => m[1]), ['false', 'true']);
  assert.equal(html.match(/badge changed">Changed/g).length, 1);
  assert.deepEqual(readFileSync(join(baseline, 'second.jpg')), previous);
});

test('an explicit scenario list retains rows even with no platform folders', t => {
  const html = board(temp(t), '--scenarios', join(root, 'spec/fixtures/reading-states.json'));
  assert.match(html, /reading.unavailable.inProgress/);
  assert.equal(html.match(/Missing capture/g).length, 4 * fixture('fixtures/reading-states.json').scenarios.length);
});
