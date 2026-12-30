import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { after, describe, test } from 'node:test';
import { Readable } from 'node:stream';
import { buildSync } from 'esbuild';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { removeDir, useTempDataDir } from './helpers.mjs';
import { ROOM_LIMIT, safeCover, validateRoom } from '../src/lib/roomValidator.mjs';

const dir = useTempDataDir();
const { buildApp } = await import('../server/app.mjs');
const { db } = await import('../server/db.mjs');
const app = await buildApp({ logLevel: 'silent' });
after(async () => {
  await app.close();
  db.close();
  removeDir(dir);
});

const fixture = (name) =>
  JSON.parse(readFileSync(new URL('../src/lib/rooms/' + name + '.json', import.meta.url), 'utf8'));
const study = fixture('study-alcove'),
  midnight = fixture('midnight-conservatory');
const url = '/api/room';
const json = { 'content-type': 'application/json' };
const put = (payload, headers = json) => app.inject({ method: 'PUT', url, payload, headers });
const get = async () => (await app.inject({ method: 'GET', url })).json();
const catalogue = async () => (await app.inject({ method: 'GET', url: '/api/books' })).json();

describe('library room persistence', () => {
  test('the singleton is separate from settings, survives app restart and never changes books', async () => {
    assert.deepEqual(await get(), { room: null });
    const before = await catalogue();
    const settings = db.prepare('SELECT * FROM settings').all();
    for (const room of [study, midnight, midnight]) {
      const response = await put(room);
      assert.equal(response.statusCode, 200, response.body);
      assert.deepEqual(response.json(), { ok: true });
      assert.deepEqual(await get(), { room });
    }
    assert.deepEqual(db.prepare('SELECT * FROM settings').all(), settings);
    assert.equal(db.prepare('SELECT count(*) AS n FROM library_rooms').get().n, 1);
    const next = await buildApp({ logLevel: 'silent' });
    try {
      assert.deepEqual((await next.inject({ method: 'GET', url })).json(), { room: midnight });
      for (let i = 0; i < 2; i++) {
        const result = await next.inject({ method: 'DELETE', url, headers: json });
        assert.deepEqual(result.json(), { ok: true });
        assert.deepEqual(await get(), { room: null });
      }
    } finally {
      await next.close();
    }
    assert.deepEqual(await catalogue(), before);
  });
  test('validates exact UTF-8 bytes including streamed bodies before replacing the row', async () => {
    const raw = JSON.stringify(study);
    const full = raw + ' '.repeat(ROOM_LIMIT - Buffer.byteLength(raw));
    assert.equal((await put(full)).statusCode, 200);
    for (const data of [
      full + ' ',
      'é'.repeat(ROOM_LIMIT / 2 + 1),
      Readable.from([Buffer.from(full), Buffer.from('x')])
    ]) {
      const res = await put(data, data instanceof Readable ? { ...json, 'transfer-encoding': 'chunked' } : json);
      assert.equal(res.statusCode, 413, res.body);
      assert.deepEqual(res.json(), { error: 'Room exceeds 5 MiB' });
    }
    const streamed = await put(Readable.from([Buffer.from(full), Buffer.from('x')]));
    assert.equal(streamed.statusCode, 413, streamed.body);
    const invalid = Buffer.from(raw);
    invalid[invalid.indexOf('Study')] = 0xff;
    for (const data of ['{', 'null', 'true', '', invalid, raw.replace('"name":', '"__proto__":{},"name":')]) {
      const res = await put(data);
      assert.equal(res.statusCode, 400, res.body);
      assert.deepEqual(res.json(), { error: 'Invalid folio.room.v2 document' });
    }
    assert.deepEqual(await get(), { room: study });
  });
  test('closed schema, references, duplicate IDs, limits and cover policy fail atomically', async () => {
    const base = {
      ...study,
      strings: midnight.strings.map((w) => ({ ...w, a: { ...w.a, shelf_id: 'study' }, b: { ...w.b, shelf_id: null } }))
    };
    assert.equal((await put(base)).statusCode, 200);
    const time = db.prepare('SELECT updated_at FROM library_rooms').get();
    const attacks = [
      'file:///secret',
      '/covers/fake.jpg',
      '/data/covers/private.jpg',
      'https://u:p@example.org/a',
      'https://127.0.0.1/a',
      'https://a.local/a',
      'https://example.org/%2e%2e/file',
      'https://example.org/../file',
      'https://example.org:8443/a',
      'https://example.org/?token=secret',
      'https://x.nip.io/a',
      'https://[::1]/a'
    ];
    const changes = [
      (r) => {
        r.library_id = 'foo';
      },
      (r) => {
        r.schema = 'folio.room.v1';
      },
      (r) => {
        r.name = ' ';
      },
      (r) => {
        r.mode = 'blueprint';
      },
      (r) => {
        r.wall.tint = '#fff';
      },
      (r) => {
        r.grid_unit = '24';
      },
      (r) => {
        r.shelves[0].w = 625;
      },
      (r) => {
        r.shelves[0].joinable = 1;
      },
      (r) => {
        r.shelves[0].light_power = 55.2;
      },
      (r) => {
        r.shelves[0].bind.kind = 'all';
      },
      (r) => {
        delete r.shelves[0].wood;
      },
      (r) => {
        r.objects[0].shelf_id = 'missing';
      },
      (r) => {
        r.objects[0].type = 'catSticker';
      },
      (r) => {
        r.objects[0].scale = 0.39;
      },
      (r) => {
        r.objects[0].text = '📚'.repeat(251);
      },
      (r) => {
        r.strings[0].a.x = 10001;
      },
      (r) => {
        r.strings[0].b.y = -10001;
      },
      (r) => {
        r.strings[0].a.shelf_id = 'x';
      },
      (r) => {
        r.strings[0].b.shelf_id = 'x';
      },
      (r) => {
        r.strings[0].sag = 0;
      },
      (r) => {
        r.book_overrides[0].shelf_id = 'x';
      },
      (r) => {
        r.book_overrides[0].ribbon = 'false';
      },
      (r) => {
        r.books[0].epub_path = 'secret';
      },
      (r) => {
        r.books[0].pages = 0;
      },
      (r) => {
        r.books[0].api_key = 'secret';
      },
      (r) => {
        r.books = Array(2001).fill(r.books[0]);
      },
      ...['shelves', 'strings', 'objects'].map((k) => (r) => {
        r[k].push(r[k][0]);
      }),
      ...attacks.map((url) => (r) => {
        r.books[0].cover_url = url;
      })
    ];
    for (const change of changes) {
      const r = structuredClone(base);
      change(r);
      const response = await put(r);
      assert.equal(response.statusCode, 400, String(change));
      assert.deepEqual(response.json(), { error: 'Invalid folio.room.v2 document' });
    }
    assert.deepEqual(await get(), { room: base });
    assert.deepEqual(db.prepare('SELECT updated_at FROM library_rooms').get(), time);
  });
  test('Basic and signed cookie protect every route and cross-site writes are refused', async () => {
    const secure = await buildApp({ logLevel: 'silent', auth: { username: 'owner', password: 'test-password' } });
    try {
      const auth = { authorization: 'Basic ' + Buffer.from('owner:test-password').toString('base64') };
      const login = await secure.inject({ method: 'GET', url, headers: auth });
      assert.equal(login.statusCode, 200);
      const cookie = String(login.headers['set-cookie']).split(';')[0];
      for (const method of ['GET', 'PUT', 'DELETE']) {
        const req = { method, url, ...(method === 'PUT' ? { payload: midnight } : {}) };
        assert.equal((await secure.inject(req)).statusCode, 401);
        if (method !== 'GET')
          for (const cross of [{ 'sec-fetch-site': 'cross-site' }, { origin: 'https://elsewhere.example' }]) {
            assert.equal((await secure.inject({ ...req, headers: { cookie, ...cross } })).statusCode, 403);
          }
        assert.equal((await secure.inject({ ...req, headers: { cookie } })).statusCode, 200);
      }
    } finally {
      await secure.close();
    }
  });
});

const { outputFiles } = buildSync({
  stdin: {
    contents:
      ['roomSchema', 'roomPresets', 'roomJoinery', 'roomFlow', 'roomExchange', 'roomPacking', 'shelfExport']
        .map((name) => "export * from './src/lib/" + name + "';")
        .join('\n') +
      "\nexport * from './src/components/creator/RoomProps';\nexport { offlineFallback } from './src/components/creator/useRoom';",
    resolveDir: fileURLToPath(new URL('../', import.meta.url))
  },
  bundle: true,
  write: false,
  external: ['react'],
  define: { 'import.meta.env.PROD': 'false' },
  platform: 'node',
  format: 'cjs',
  jsx: 'automatic'
});
const mod = { exports: {} };
new Function('module', 'require', outputFiles[0].text)(mod, createRequire(import.meta.url));
const {
  cabinetGroups,
  joinery,
  connects,
  connectors,
  snapShelf,
  resizeShelf,
  removeShelf,
  flowBooks,
  override,
  moveBook,
  packShelf,
  edition,
  preset,
  decor,
  props,
  stickers,
  RoomPiece,
  DecorArt,
  serializeRoom,
  parsePortable,
  previewRoom,
  serializeShelf,
  DEFAULT_DESIGN,
  offlineFallback
} = mod.exports;

describe('wall and canvas', () => {
  test('continuous fluting and exposed molding emerge and disappear at the quarter-unit boundary', () => {
    const [group] = cabinetGroups(study.shelves);
    assert.equal(group.length, 4);
    const trim = joinery(group);
    assert.deepEqual(
      trim.filter((t) => t.kind === 'post').map((t) => [t.left, t.top, t.width, t.height]),
      [
        [-19, -257, 38, 582],
        [437, -257, 38, 582],
        [893, -257, 38, 582]
      ]
    );
    assert.deepEqual(
      trim.filter((t) => t.kind !== 'post').map((t) => [t.kind, t.left, t.top, t.width, t.height]),
      [
        ['crown', -24, -313, 960, 60],
        ['foot', -24, 321, 960, 40]
      ]
    );
    const [a, b] = study.shelves;
    assert.ok(connects(a, { ...b, x: 456.249 }));
    assert.ok(!connects(a, { ...b, x: 456.25 }));
    assert.deepEqual(cabinetGroups([a, { ...b, joinable: false }]), []);
    const stepped = joinery(cabinetGroups(study.shelves.slice(0, 3))[0]);
    assert.equal(stepped.filter((t) => t.kind === 'foot').length, 2);
  });
  test('magnetic preview, fractional freedom, grid and aligned resize preserve attached pins', () => {
    const s = study.shelves[4];
    const drop = snapShelf(study, s, { x: 926, y: 6 }, 1, true, true);
    assert.deepEqual([drop.next.x, drop.next.y, drop.seam.seam], [912, 0, 912]);
    assert.equal(snapShelf(study, s, { x: 1077.2, y: 45 }, 1, false, false).next.x, 1077.2);
    const aligned = snapShelf(study, s, { x: 1770, y: 3 }, 1, true, true);
    assert.equal(aligned.guides.y, 0);
    assert.equal(aligned.next.x % 24, 0);
    const room = structuredClone(midnight);
    resizeShelf(room, room.shelves[4], 800, 'left');
    assert.equal(room.shelves[4].w, 624);
    assert.equal(room.shelves[5].w, 624);
    assert.equal(room.shelves[0].x, -168);
    assert.equal(room.strings[0].b.x, 624);
    assert.equal(room.objects[3].x, (348 * 624) / 456);
    assert.equal(cabinetGroups(room.shelves)[0].length, 6);
  });
  test('Midnight Conservatory flow follows the fixture, reserves order, survives additions and detaches to world space', () => {
    const room = structuredClone(midnight);
    const books = Array.from({ length: 8 }, (_, i) => ({
      id: String(i),
      shelf_id: i < 5 ? 'library' : null,
      shelf_room: i === 4 ? 'Study' : '',
      tags: i === 1 || i === 2 ? 'Classics Archive' : i === 3 ? 'Gothic Corner' : ''
    }));
    const flow = () => flowBooks(room, books, '0');
    const rows = flow();
    assert.deepEqual(
      room.shelves.map((s) => rows.get(s.id).map((b) => b.book_ref)),
      [['1'], ['0'], ['2'], ['4'], ['3'], ['5', '6', '7']]
    );
    moveBook(room, rows, rows.get('garden')[0], 'glasshouse', '1');
    Object.assign(room.book_overrides[0], { ribbon: true, pose: 'lean', binding_style: 'chapbook' });
    books.push({ ...books[1], id: 'new' });
    assert.equal(flow().get('glasshouse')[0].book_ref, '3');
    assert.equal(flow().get('glasshouse')[0].ribbon, true);
    assert.equal(flow().get('glasshouse')[0].binding_style, 'chapbook');
    removeShelf(room, flow(), room.shelves[4]);
    assert.deepEqual(room.strings[0].b, { shelf_id: null, x: 1368, y: -251 });
    assert.equal(room.objects[3].x, 1260);
    removeShelf(room, flow(), room.shelves[0]);
    assert.ok(
      flow()
        .get(null)
        .some((b) => b.book_ref === '3')
    );
    assert.equal([...flow().values()].flat().length, books.length);
    assert.ok(validateRoom(room));
  });
  test('auto-flow respects sparse reservations, ties and the unshelved tray', () => {
    const room = preset('blank_studio');
    room.shelves[0].bind = { kind: 'shelf_id', value: 's1' };
    const books = ['a', 'b', 'c', 'd', 'e'].map((id) => ({ id, shelf_id: 's1', tags: '' }));
    room.book_overrides = ['d', 'e', 'a'].map((book_ref, index) => ({
      book_ref,
      shelf_id: index === 2 ? null : 'first',
      order: 1,
      binding_style: null,
      ribbon: true,
      pose: 'lean'
    }));
    const rows = flowBooks(room, books);
    assert.deepEqual(
      rows.get('first').map((p) => p.book_ref),
      ['b', 'd', 'e', 'c']
    );
    assert.deepEqual(
      rows.get(null).map((p) => p.book_ref),
      ['a']
    );
    moveBook(room, rows, rows.get('first')[3], 'first', 'd');
    assert.deepEqual(
      flowBooks(room, books)
        .get('first')
        .map((p) => p.book_ref),
      ['b', 'c', 'd', 'e']
    );
    room.book_overrides = [];
    assert.deepEqual(
      flowBooks(room, books)
        .get('first')
        .map((p) => p.book_ref),
      ['a', 'b', 'c', 'd', 'e']
    );
  });
  test('packs tapered stacks and a lone lean on the same baseline without distortion', () => {
    const books = study.books
      .slice(0, 4)
      .map((b, i) =>
        edition({ ...study.book_overrides[i], book: { ...b, id: b.book_ref }, pose: i === 3 ? 'lean' : 'stack' })
      );
    const slots = [...packShelf(study.shelves[0], books, [], true).values()];
    assert.equal(slots[0].w, slots[0].length + 16);
    assert.ok(slots[0].length > slots[1].length && slots[1].length > slots[2].length);
    assert.equal(slots[1].lift, slots[0].h);
    assert.equal(slots[0].above.length, slots[1].length);
    assert.equal(slots[3].angle, 9);
    assert.ok(slots[3].stop > 0);
    assert.equal(slots[3].y + slots[3].h, -7);
  });
  test('all 26 vector designs and imported text are inert, with unique instance gradients', async () => {
    assert.equal(Object.keys(props).length, 11);
    assert.equal(Object.keys(stickers).length, 15);
    const types = Object.keys(decor);
    assert.equal(types.length, 26);
    const text = '<img src=x onerror="alert(1)">';
    const r = structuredClone(study);
    r.objects = types.map((type, i) => ({ ...study.objects[3], type, text, by: text, id: String(i) }));
    assert.equal((await put(r)).statusCode, 200);
    assert.deepEqual(await get(), { room: r });
    const html = renderToStaticMarkup(
      React.createElement(
        'div',
        null,
        ...r.objects.flatMap((piece, i) => [
          React.createElement(RoomPiece, { piece, at: piece, key: 'p' + i }),
          React.createElement(DecorArt, { type: piece.type, key: 'a' + i })
        ])
      )
    );
    assert.match(html, /&lt;img/);
    assert.doesNotMatch(html, /<img /);
    const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
    assert.equal(new Set(ids).size, ids.length);
  });
  test('portable snapshots, blank blueprints, presets and legacy shelves stay private', async () => {
    const books = await catalogue();
    for (const key of ['study_alcove', 'grand_wall', 'collectors_canvas', 'blank_studio', 'custom'])
      assert.ok(validateRoom(preset(key, books, [])));
    const full = serializeRoom(study, books, 'full_room');
    assert.doesNotMatch(full, /epub_path|lent_to|marginalia|source_name|bk-gatsby/);
    const parsed = parsePortable(full);
    const reversed = parsePortable(serializeRoom(study, [...books].reverse(), 'full_room'));
    assert.deepEqual(parsed.book_overrides, reversed.book_overrides);
    assert.equal(previewRoom(parsed, books).matched, books.length);
    assert.equal(previewRoom(parsed, books).room.book_overrides.length, books.length);
    assert.equal(
      parsePortable(serializeRoom(study, books, 'full_room', true)).books[0].marginalia,
      books[0].marginalia
    );
    const blank = parsePortable(serializeRoom(study, books, 'blueprint'));
    assert.deepEqual(blank.books, []);
    assert.deepEqual(blank.book_overrides, []);
    assert.deepEqual(blank.shelves, study.shelves);
    const legacy = parsePortable(serializeShelf({ name: 'History', room: 'Study' }, DEFAULT_DESIGN, books));
    assert.ok(validateRoom(legacy));
    assert.equal(legacy.books.length, books.length);
    assert.equal(previewRoom(legacy, books).matched, books.length);
    assert.throws(() => parsePortable('é'.repeat(ROOM_LIMIT / 2 + 1)), /5 MiB/);
  });
  test('unsorted book_overrides preserve order & tie order, and order: 2000 ties never lock out edits', () => {
    const room = preset('blank_studio');
    room.shelves[0].bind = { kind: 'shelf_id', value: 's1' };
    const books = ['a', 'b', 'c', 'd', 'e', 'f'].map((id) => ({ id, shelf_id: 's1', tags: '' }));
    room.book_overrides = [
      { book_ref: 'c', shelf_id: 'first', order: 0, pose: 'spine', binding_style: null, ribbon: false },
      { book_ref: 'a', shelf_id: 'first', order: 2, pose: 'spine', binding_style: null, ribbon: false },
      { book_ref: 'b', shelf_id: 'first', order: 0, pose: 'spine', binding_style: null, ribbon: false },
      { book_ref: 'e', shelf_id: 'first', order: 2000, pose: 'spine', binding_style: null, ribbon: false },
      { book_ref: 'f', shelf_id: 'first', order: 2000, pose: 'spine', binding_style: null, ribbon: false }
    ];
    const rows = flowBooks(room, books);
    // Ascending order with array order preserved on ties (c before b at 0, e before f at 2000); auto-flow d takes 3.
    assert.deepEqual(
      rows.get('first').map((p) => p.book_ref),
      ['c', 'b', 'a', 'd', 'e', 'f']
    );
    assert.ok(rows.get('first').every((p) => p.order >= 0 && p.order <= 2000));
    // Subsequent edits on the tied order: 2000 book stay valid (never generate order: 2001).
    const tiedSecond = rows.get('first').find((p) => p.book_ref === 'f');
    override(room, tiedSecond, { ribbon: true });
    assert.ok(validateRoom(room));
    assert.equal(room.book_overrides.find((o) => o.book_ref === 'f').order, 2000);
    // Moving / reordering normalizes dense 0..n-1 indices and remains valid.
    moveBook(room, rows, tiedSecond, 'first', 'e');
    assert.ok(validateRoom(room));
    assert.deepEqual(
      flowBooks(room, books)
        .get('first')
        .map((p) => p.book_ref),
      ['c', 'b', 'a', 'd', 'f', 'e']
    );
    // Removing a shelf with order: 2000 ties keeps unshelved overrides valid.
    const tiedRoom = preset('blank_studio');
    tiedRoom.book_overrides = [
      { book_ref: 'e', shelf_id: 'first', order: 2000, pose: 'spine', binding_style: null, ribbon: false },
      { book_ref: 'f', shelf_id: 'first', order: 2000, pose: 'spine', binding_style: null, ribbon: false }
    ];
    removeShelf(tiedRoom, flowBooks(tiedRoom, books), tiedRoom.shelves[0]);
    assert.ok(validateRoom(tiedRoom));
  });
  test('moving a book onto a Stack Pedestal switches its pose to stack', () => {
    const room = structuredClone(study);
    const stack = room.shelves.find((s) => s.kind === 'stack');
    const shelf = room.shelves.find((s) => s.kind === 'shelf');
    assert.ok(stack && shelf);
    const books = [{ id: 'b1', shelf_id: null, shelf_room: '', tags: '' }];
    room.book_overrides = [
      { book_ref: 'b1', shelf_id: shelf.id, order: 0, pose: 'spine', binding_style: null, ribbon: false }
    ];
    const rows = flowBooks(room, books);
    assert.equal(rows.get(shelf.id)[0].pose, 'spine');
    moveBook(room, rows, rows.get(shelf.id)[0], stack.id);
    assert.ok(validateRoom(room));
    const after = flowBooks(room, books).get(stack.id);
    assert.equal(after.length, 1);
    assert.equal(after[0].book_ref, 'b1');
    assert.equal(after[0].pose, 'stack');
  });
  test('resizeShelf clamps group-wide safe delta near ±10000 without overlapping neighbors and connectors adapt column width', () => {
    // Near -10000 on left edge resize: neighbor bay hits -10000, resized column stops cleanly with zero overlap.
    const leftRoom = preset('blank_studio');
    leftRoom.shelves = [
      { ...leftRoom.shelves[0], id: 'left', x: -9900, y: 0, w: 456, joinable: true },
      { ...leftRoom.shelves[0], id: 'right', x: -9444, y: 0, w: 456, joinable: true }
    ];
    resizeShelf(leftRoom, leftRoom.shelves[1], 624, 'left');
    assert.ok(validateRoom(leftRoom));
    assert.equal(leftRoom.shelves[0].x, -10000);
    assert.equal(leftRoom.shelves[0].x + leftRoom.shelves[0].w, leftRoom.shelves[1].x);
    assert.equal(leftRoom.shelves[1].w, 556);
    assert.equal(cabinetGroups(leftRoom.shelves)[0].length, 2);

    // Near +10000 on right edge resize: neighbor bay hits +10000, resized column stops cleanly with zero overlap.
    const rightRoom = preset('blank_studio');
    rightRoom.shelves = [
      { ...rightRoom.shelves[0], id: 'left', x: 9444, y: 0, w: 456, joinable: true },
      { ...rightRoom.shelves[0], id: 'right', x: 9900, y: 0, w: 456, joinable: true }
    ];
    resizeShelf(rightRoom, rightRoom.shelves[0], 624, 'right');
    assert.ok(validateRoom(rightRoom));
    assert.equal(rightRoom.shelves[1].x, 10000);
    assert.equal(rightRoom.shelves[0].x + rightRoom.shelves[0].w, rightRoom.shelves[1].x);
    assert.equal(rightRoom.shelves[0].w, 556);
    assert.equal(cabinetGroups(rightRoom.shelves)[0].length, 2);

    // Tap-to-Place connectors for resized columns emit Above/Below matching the column width.
    const wide = preset('blank_studio');
    wide.shelves[0].w = 624;
    const slots = connectors(wide.shelves, 456, 1, undefined, true);
    const above = slots.find((s) => s.side === 'Above');
    const below = slots.find((s) => s.side === 'Below');
    assert.equal(above?.w, 624);
    assert.equal(below?.w, 624);
  });
  test('safeCover allows benign query parameters like ?v=2 while blocking secrets, fragments and traversal', () => {
    assert.ok(safeCover('https://cdn.example.org/cover.jpg?v=2'));
    assert.ok(safeCover('https://cdn.example.org/cover.jpg?v=2&dpr=2&format=webp'));
    assert.ok(safeCover('https://covers.openlibrary.org/b/id/123-L.jpg?default=false'));
    for (const blocked of [
      'https://cdn.example.org/cover.jpg?token=abc',
      'https://cdn.example.org/cover.jpg?api_key=1',
      'https://cdn.example.org/cover.jpg?api-key=1',
      'https://cdn.example.org/cover.jpg?X-Amz-Signature=1',
      'https://cdn.example.org/cover.jpg?X-Amz-Credential=abc',
      'https://cdn.example.org/cover.jpg?X-Goog-Signature=1',
      'https://cdn.example.org/cover.jpg?key=secret',
      'https://cdn.example.org/cover.jpg?auth=1',
      'https://cdn.example.org/cover.jpg?session=xyz',
      'https://cdn.example.org/cover.jpg?password=pw',
      'https://cdn.example.org/cover.jpg?%74oken=abc',
      'https://cdn.example.org/cover.jpg?v=2#frag',
      'https://cdn.example.org/cover.jpg?p=../secret',
      'https://cdn.example.org/cover.jpg?p=%2e%2e/secret'
    ]) {
      assert.equal(safeCover(blocked), false, blocked);
    }
  });
  test('offline initial load guard never synthesizes editable null state without a cached snapshot or pending write', () => {
    const empty = offlineFallback({ value: null, pending: false });
    assert.equal(empty.saved, undefined);
    assert.equal(empty.latest, undefined);
    assert.match(empty.status, /Retry/);

    const cachedSnapshot = offlineFallback({ value: study, pending: false });
    assert.equal(cachedSnapshot.saved, study);
    assert.equal(cachedSnapshot.latest, undefined);

    const pendingEdit = offlineFallback({ value: study, pending: true });
    assert.equal(pendingEdit.saved, study);
    assert.equal(pendingEdit.latest, study);

    const pendingReset = offlineFallback({ value: null, pending: true });
    assert.equal(pendingReset.saved, null);
    assert.equal(pendingReset.latest, null);
  });
});
