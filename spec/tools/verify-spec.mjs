import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const maxFileBytes = 5 * 1024 * 1024;
const text = value => typeof value === 'string' && value.trim().length > 0;

function load(file, maxBytes) {
  try {
    const path = join(root, 'spec', file);
    if (maxBytes) assert(statSync(path).size <= maxBytes, `File exceeds ${maxBytes} bytes`);
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(path)));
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

// Interpret only the field constraints used by the portable schemas. Keep the standalone
// verifier offline and use the schema itself as the source of bounds and enums.
function checkField(value, rule, defs, path) {
  if (rule.$ref) rule = defs[rule.$ref.slice('#/$defs/'.length)];
  const type = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
  const types = [rule.type].flat();
  assert(types.includes(type) || (types.includes('integer') && Number.isInteger(value)),
    `${path}: expected ${types.join(' or ')}`);
  if (rule.const !== undefined) assert(value === rule.const, `${path}: expected ${rule.const}`);
  if (rule.enum) assert(rule.enum.includes(value), `${path}: unknown value`);

  if (type === 'object') {
    assert.equal(rule.additionalProperties, false, `${path}: expected closed schema`);
    for (const key of rule.required) assert(Object.hasOwn(value, key), `${path}.${key}: missing field`);
    for (const [key, field] of Object.entries(value)) {
      assert(Object.hasOwn(rule.properties, key), `${path}.${key}: unexpected field`);
      checkField(field, rule.properties[key], defs, `${path}.${key}`);
    }
  } else if (type === 'array') {
    assert(value.length <= rule.maxItems, `${path}: maximum ${rule.maxItems} items`);
    value.forEach((item, i) => checkField(item, rule.items, defs, `${path}[${i}]`));
  } else if (type === 'number') {
    const { minimum = -Infinity, maximum = Infinity } = rule;
    assert(Number.isFinite(value) && value >= minimum && value <= maximum,
      `${path}: expected ${minimum}..${maximum}`);
  } else if (type === 'string') {
    const length = [...value].length;
    assert(length >= (rule.minLength ?? 0) && length <= (rule.maxLength ?? Infinity), `${path}: invalid length`);
    if (rule.anyOf) checkCoverUrl(value, rule.anyOf, path);
    if (rule.pattern) assert(new RegExp(rule.pattern, 'u').test(value), `${path}: invalid format`);
  }
}

// Both portable schemas use anyOf only for cover_url. Screen references offline.
function checkCoverUrl(value, [local, remote], path) {
  if (local.enum.includes(value)) return;
  const error = `${path}: unknown or unsafe cover`;
  const url = URL.parse(value);
  const https = new RegExp(remote.pattern, 'u');
  assert(https.test(value) && url && url.protocol === 'https:' && !url.username && !url.password && !url.port, error);
  assert(!/(^|\.)(localhost|local|internal|lan|home|home\.arpa|localdomain)$/i.test(url.hostname), error);
  assert(!/(?:^|\/)(?:\.|%2e){1,2}(?:\/|[?#]|$)|%2f|%5c/i.test(value), error);
  for (const key of url.searchParams.keys()) {
    assert(!/(token|password|secret|signature|credential|api[_-]?key|^key$|^sig$|^auth$)/i.test(key), error);
  }
}

function checkShelf(covers) {
  const schema = load('shelf/folio-shelf-v1.schema.json');
  const shelf = load('shelf/example-shelf.folio-shelf.json', maxFileBytes);
  assert.equal(schema.properties.schema.const, 'folio.shelf.v1');
  checkField(shelf, schema, schema.$defs, 'shelf');
  if (shelf.design.stickers.length) uniqueIds(shelf.design.stickers, 'sticker');

  const slot = schema.$defs.slot.properties;
  const paths = [...covers].map(id => `/covers/${id}.jpg`);
  assert.deepEqual(slot.cover_url.anyOf[0].enum.toSorted(), ['', ...paths].sort(), 'Shelf cover manifest drift');
  return slot;
}

const roomTypes = [
  'candle', 'pillar', 'lamp', 'coffee', 'ivy', 'cat', 'sphere', 'clock', 'end', 'box', 'print',
  'badge', 'extra_plate', 'note', 'due', 'crest', 'sprig', 'wax', 'folio_seal', 'moon', 'moth',
  'poppy', 'star', 'celestial', 'cat_sticker', 'cup_sticker'
];

function checkRoomSchema(schema, slot) {
  const { properties, $defs } = schema;
  assert.equal(schema.$schema, 'https://json-schema.org/draft/2020-12/schema');
  assert.deepEqual(properties.mode.enum, ['full_room', 'blueprint']);
  for (const [key, value] of Object.entries({ schema: 'folio.room.v2', grid_unit: 24, tier_pitch: 288, bay_width: 456 })) {
    assert.equal(properties[key].const, value, `Room ${key} drift`);
  }
  const caps = { shelves: 120, objects: 200, strings: 40, book_overrides: 2000, books: 2000 };
  for (const [key, limit] of Object.entries(caps)) {
    assert.equal(properties[key].maxItems, limit, `Room ${key} limit drift`);
  }
  for (const rule of [schema, properties.wall, $defs.shelf.properties.bind, ...Object.values($defs)]) {
    if (rule.type !== 'object') continue;
    assert.equal(rule.additionalProperties, false, 'Expected closed room schema');
    const required = Object.keys(rule.properties).filter(key => rule !== $defs.book || key !== 'marginalia');
    assert.deepEqual(rule.required.toSorted(), required.sort(), 'Room required fields drift');
  }
  assert.deepEqual($defs.object.properties.type.enum.toSorted(), roomTypes.toSorted(), 'Room object types drift');
  for (const [key, field] of Object.entries(slot)) {
    if (key !== 'lean_deg' && key !== 'display') {
      assert.deepEqual($defs.book.properties[key], field, `Room snapshot ${key} drift`);
    }
  }
  // The only conditional in these schemas. Check its shape before applying it in checkRoom.
  assert.deepEqual(schema.if, { properties: { mode: { const: 'blueprint' } }, required: ['mode'] }, 'Blueprint condition drift');
  assert.deepEqual(schema.then, { properties: { books: { type: 'array', maxItems: 0 } } }, 'Blueprint books limit drift');
}

function checkRoom(room, schema, path) {
  checkField(room, schema, schema.$defs, path);
  if (room.mode === schema.if.properties.mode.const) {
    assert.equal(room.books.length, schema.then.properties.books.maxItems, `${path}: blueprint books must be empty`);
  }
  const shelves = room.shelves.length ? uniqueIds(room.shelves, `${path} shelf`) : new Set();
  if (room.objects.length) uniqueIds(room.objects, `${path} object`);
  if (room.strings.length) uniqueIds(room.strings, `${path} string`);
  const checkRef = ({ shelf_id }, at) => {
    assert(shelf_id === null || shelves.has(shelf_id), `${path}.${at}: unknown shelf_id`);
  };
  room.objects.forEach((o, i) => checkRef(o, `objects[${i}]`));
  room.strings.forEach(({ a, b }, i) => {
    checkRef(a, `strings[${i}].a`);
    checkRef(b, `strings[${i}].b`);
  });
  room.book_overrides.forEach((b, i) => checkRef(b, `book_overrides[${i}]`));
}

function checkRoomApi(schema) {
  const contract = load('api/room-contract.json');
  assert.equal(contract.schema, schema.properties.schema.const);
  assert.equal(contract.schema_path, 'room/folio-room-v2.schema.json');
  assert.equal(contract.content_type, 'application/json');
  assert.equal(contract.max_payload_bytes, maxFileBytes, 'Room payload limit drift');
  assert(contract.validation.length && contract.validation.every(text), 'Missing room validation rules');
  const { path, GET, PUT, DELETE } = contract.room;
  assert.equal(path, '/api/room');
  assert.equal(GET.body, null);
  assert.equal(DELETE.body, null);
  assert.equal(PUT.idempotent, true);
  assert.equal(DELETE.idempotent, true);
  checkRoom(PUT.body, schema, 'PUT /api/room');
  assert.deepEqual(GET.responses, { 200: { room: PUT.body } }, 'GET must return the saved room');
  assert.deepEqual(GET.when_absent, { 200: { room: null } });
  assert.deepEqual(DELETE.responses, { 200: { ok: true } });
  assert.deepEqual(PUT.responses[200], DELETE.responses[200]);
  for (const status of [400, 413]) {
    assert(text(PUT.responses[status]?.error), `Missing room ${status} error`);
  }
}

function checkRooms(slot) {
  const schema = load('room/folio-room-v2.schema.json');
  checkRoomSchema(schema, slot);
  const types = new Set();
  for (const [mode, name] of [['full_room', 'study-alcove'], ['blueprint', 'midnight-conservatory']]) {
    const file = `room/example-${name}.folio-room.json`;
    const room = load(file, maxFileBytes);
    checkRoom(room, schema, file);
    assert.equal(room.mode, mode, `${file}: expected ${mode}`);
    for (const object of room.objects) types.add(object.type);
  }
  assert.deepEqual(types, new Set(roomTypes), 'Room examples must cover all 26 object types');
  checkRoomApi(schema);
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
  assert.equal(rules['library.creator']?.hub, null, 'Library layout is client-side');
  assert(text(rules['room.sync']?.hub), 'Missing Hub room sync check');
  const mobileIds = ['mobile.safe-areas-and-ime', 'mobile.touch-targets', 'mobile.creator-ergonomics', 'mobile.foldable-postures'];
  for (const id of mobileIds) {
    assert.equal(rules[id]?.hub, null, `${id} is client-side`);
  }
  for (const id of ['reading.primary-action', 'clubs.poll.unvote', 'page.header-rhythm', 'controls.dropdowns',
    'sheets.actions', 'auth.provider-parity', 'books.3d-and-covers', 'library.creator', 'room.sync', ...mobileIds]) {
    assert(text(rules[id]?.check), `Missing check for ${id}`);
    for (const platform of platforms) {
      const cell = rules[id][platform];
      assert(text(cell) || (platform === 'hub' && cell === null), `${id}: missing ${platform}`);
    }
  }
}

try {
  const covers = checkCovers();
  const slot = checkShelf(covers);
  checkRooms(slot);
  const count = checkFixtures(covers);
  checkClubs();
  checkMatrix();
  console.log(`Verified ${covers.size} covers, folio.shelf.v1, folio.room.v2, room sync, demo library, ${count} reading scenarios, polls, SSE and parity matrix.`);
} catch (error) {
  console.error(`Spec verification failed: ${error.message}`);
  process.exitCode = 1;
}
