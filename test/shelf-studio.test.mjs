import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { describe, test } from 'node:test';
import { buildSync } from 'esbuild';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

// Compile the actual TS/TSX modules in memory, including on Node 22.13 (before TS stripping by default).
const { outputFiles } = buildSync({
  stdin: {
    contents: `
      export * from './src/lib/shelfExport';
      export * from './src/shelfPrefs';
      export * from './src/lib/shelfLayout';
      export * from './src/components/Book3D';
      export * from './src/components/ShelfTier';
    `,
    resolveDir: fileURLToPath(new URL('../', import.meta.url))
  },
  bundle: true, write: false, external: ['react'], platform: 'node', format: 'cjs', jsx: 'automatic'
});
const mod = { exports: {} };
new Function('module', 'require', outputFiles[0].text)(mod, createRequire(import.meta.url));
const {
  DEFAULT_DESIGN, parseShelf, serializeShelf, safeCover, mergePreview, shelfFilename, migrateShelfPrefs,
  importNewShelf, packShelfRows, GAPS, designFor, MAX_SHELF_BYTES, getBook3DDimensions, Book3D, ShelfTier
} = mod.exports;

const shelf = { id: 's1', name: 'After Midnight', room: 'Study' };
const theBook = {
  id: 'private-id', title: 'Dracula', author: 'Bram Stoker', isbn: '978-0-123456-78-9', pages: 418,
  spine_color: '#693c42', spine_dark: '#40252a', cover_url: '/covers/dracula.jpg', slot_index: 2,
  lent_to: 'borrower', epub_path: 'private-file.epub', marginalia: 'my notes', api_key: 'secret'
};
const sticker = { id: 'moon', kind: 'crescent_moon', x: 0.9, y: 0.18, scale: 1.2, rotation_deg: -12, target: 'wall' };
const design = {
  ...DEFAULT_DESIGN, finish: 'walnut', lighting: 'fairy_lights', shelf_color: '#aAbBcc',
  engraving: { text: 'Just one more chapter', style: 'brass_foil', font: 'italic', align: 'center' },
  stickers: [sticker, { ...sticker, id: 'badge', kind: 'badge', label: '🌙', target: 'fascia' }]
};
const placements = { [theBook.id]: { display: 'face', lean_deg: null } };
const serialized = serializeShelf(shelf, design, [theBook], placements);
function reject(alter) {
  const file = JSON.parse(serialized);
  alter(file);
  assert.throws(() => parseShelf(JSON.stringify(file)));
}

describe('folio.shelf.v1', () => {
  test('round trip preserves design, physical order, jacket, face-out display and lean', () => {
    const file = parseShelf(serialized);
    assert.equal(file.schema, 'folio.shelf.v1');
    assert.equal(shelfFilename(file.name), 'after-midnight.folio-shelf.json');
    assert.deepEqual(file.design, design);
    assert.equal(file.slots[0].display, 'face');
    assert.equal(file.slots[0].cover_url, theBook.cover_url);
    assert.equal(serializeShelf(file, file.design, [{ ...file.slots[0], id: theBook.id }], placements), serialized);
    const first = { ...theBook, id: 'first', slot_index: 1, title: 'First' };
    const sorted = parseShelf(serializeShelf(shelf, design, [theBook, first], {
      ...placements, first: { display: 'spine', lean_deg: -1.5 }
    }));
    assert.equal(sorted.slots[0].title, 'First');
    assert.equal(sorted.slots[0].lean_deg, -1.5);
  });

  test('exports only public metadata, omits private covers and requires explicit consent for marginalia', () => {
    assert.doesNotMatch(serialized, /borrower|secret|private-|my notes|lent_to|epub_path|api_key/);
    const book = { ...theBook, cover_url: '/data/covers/private.jpg' };
    assert.equal(parseShelf(serializeShelf(shelf, design, [book])).slots[0].cover_url, '');
    const placeholder = { ...book, cover_url: '/covers/gatsby.jpg' };
    assert.equal(parseShelf(serializeShelf(shelf, design, [placeholder])).slots[0].cover_url, '');
    assert.equal(parseShelf(serializeShelf(shelf, design, [book], {}, true)).slots[0].marginalia, 'my notes');
  });

  test('rejects invalid JSON, other schemas, unknown or missing fields and invalid book limits', () => {
    assert.throws(() => parseShelf('['));
    reject(f => { f.schema = 'folio.shelf.v2'; });
    reject(f => { f.name = ' '; });
    reject(f => { f.design.credentials = 'secret'; });
    reject(f => { delete f.design.engraving; });
    reject(f => { f.slots[0].lent_to = 'anyone'; });
    reject(f => { f.slots[0].epub_path = 'private.epub'; });
    reject(f => { f.slots[0].pages = 2.5; });
    reject(f => { f.slots[0].lean_deg = 4; });
    reject(f => { f.slots[0].display = 'flat'; });
    reject(f => { f.slots = Array(2001).fill(f.slots[0]); });
    assert.throws(() => parseShelf('é'.repeat(MAX_SHELF_BYTES / 2 + 1)), /5 MiB/);
    assert.throws(() => serializeShelf(shelf, design, Array(2000).fill({ ...theBook, marginalia: 'x'.repeat(4000) }), {}, true), /5 MiB/);
  });

  test('rejects malformed colors, unsupported designs, bad intensity and overlong engravings', () => {
    for (const bad of ['#abc', 'aabbcc', '#abc123ff', '#12345g', 42]) {
      reject(f => { f.design.wall_color = bad; });
      reject(f => { f.slots[0].spine_dark = bad; });
    }
    reject(f => { f.design.lighting = 'neon'; });
    reject(f => { f.design.light_intensity = 1.1; });
    reject(f => { f.design.engraving.text = 'x'.repeat(81); });
    const full = { ...design, engraving: { ...design.engraving, text: '📚'.repeat(80) } };
    assert.deepEqual(parseShelf(serializeShelf(shelf, full, [])).design, full);
  });

  test('normalizes only optional colors and marginalia', () => {
    const file = JSON.parse(serialized);
    delete file.design.shelf_color;
    delete file.slots[0].marginalia;
    const parsed = parseShelf(JSON.stringify(file));
    assert.equal(parsed.design.shelf_color, null);
    assert.equal(parsed.slots[0].marginalia, '');
  });

  test('rejects out-of-bounds sticker positions, transforms, duplicate IDs and more than 40 stickers', () => {
    for (const patch of [{ x: -0.01 }, { y: 1.01 }, { x: '1' }, { scale: 1.61 }, { rotation_deg: -31 }, { kind: 'image' }]) {
      reject(f => Object.assign(f.design.stickers[0], patch));
    }
    reject(f => { f.design.stickers[0].id = 'badge'; });
    reject(f => { f.design.stickers = Array.from({ length: 41 }, (_, i) => ({ ...sticker, id: String(i) })); });
  });

  test('permits only manifest jackets and safe HTTPS cover references', () => {
    for (const name of readdirSync(new URL('../public/covers/', import.meta.url))) assert.ok(safeCover('/covers/' + name));
    assert.ok(safeCover('https://covers.openlibrary.org/b/id/123-L.jpg?default=false'));
    for (const cover of [
      '/covers/not-bundled.jpg', '/data/covers/123.jpg', '/covers/../secret.jpg', '/covers/%2E%2e/secret',
      'file:///etc/passwd', '//example.org/cover', 'http://example.org/cover', 'https://user:pass@example.org/a',
      'https://example.org:444/a', 'https://covers.example.org/../a', 'https://a.com/%2e./x',
      'https://a.com/cover?api_key=secret', 'https://a.com/a?%74oken=secret', 'https://a.com/a#secret',
      'https://127.1/a', 'https://169.254.169.254/a', 'https://192.168.1.1/a', 'https://[::1]/a',
      'https://2130706433/a', 'https://localhost/a', 'https://books.local/a', 'https://metadata.google.internal/a'
    ]) reject(f => { f.slots[0].cover_url = cover; });
  });

  test('merge preview matches ISBN or normalized title and author and skips repeats in the incoming file', () => {
    const file = parseShelf(serialized);
    const slot = file.slots[0];
    file.slots.push({ ...slot, title: 'Other', isbn: '9780123456789' }, { ...slot, title: 'Drácula!', isbn: '' });
    const fresh = { ...slot, title: 'Carmilla', isbn: '' };
    file.slots.push(fresh, fresh);
    assert.deepEqual(mergePreview(file, [theBook]), { matched: 4, fresh: [fresh] });
  });
});

describe('Shelf Studio', () => {
  test('new shelf import rechecks for matches and creates ordered records with fresh IDs', async () => {
    const file = parseShelf(serialized);
    const first = { ...file.slots[0], title: 'Carmilla', isbn: '', cover_url: 'https://example.org/art.jpg' };
    file.slots.push(first, { ...first, title: 'The Woman in White', cover_url: '/covers/dracula.jpg' });
    const requests = [];
    const api = {
      getBooks: async () => [theBook],
      createShelf: async data => ({ ...data, id: 'new-shelf' }),
      createBook: async data => {
        requests.push(data);
        return { ...data, id: 'new-' + requests.length };
      }
    };
    const imported = await importNewShelf(api, file, () => {});
    assert.deepEqual(requests.map(r => r.title), ['Carmilla', 'The Woman in White']);
    assert.deepEqual(requests.map(r => r.cover_url), ['', '/covers/dracula.jpg']);
    assert.ok(requests.every(r => r.shelf_id === 'new-shelf' && r.shelf_import && !('id' in r) && !('display' in r)));
    assert.equal(imported.placements['new-1'].display, 'face');
  });

  test('failed creation cleans up only new books and the new shelf', async () => {
    const file = parseShelf(serialized);
    file.slots.push({ ...file.slots[0], title: 'Second', isbn: '' });
    const removed = [];
    const api = {
      getBooks: async () => [],
      createShelf: async () => ({ id: 'new-shelf' }),
      createBook: async data => {
        if (data.title === 'Second') throw new Error('out of space');
        return { ...data, id: 'new-book' };
      },
      deleteBook: async id => removed.push(id),
      deleteShelf: async id => removed.push(id)
    };
    await assert.rejects(importNewShelf(api, file, () => {}), /out of space/);
    assert.deepEqual(removed, ['new-book', 'new-shelf']);
  });

  test('mixed face-out racks reserve a pull at every density from 375px through desktop', () => {
    const list = Array.from({ length: 80 }, (_, i) => ({ id: 'b' + i, pages: 1 + (i * 173) % 1500 }));
    const faces = Object.fromEntries(list.filter((_, i) => i % 4 === 0).map(b => [b.id, { display: 'face' }]));
    for (const viewport of [375, 390, 430, 519, 520, 1440]) {
      for (const [density, gap] of Object.entries(GAPS)) {
        const narrow = viewport < 520;
        const width = viewport - (narrow ? 24 : 40);
        const rows = packShelfRows(list, width, narrow, { ...design, density }, faces);
        assert.deepEqual(rows.flatMap(row => row.slots.map(s => s.book)), list);
        for (const { slots } of rows) {
          let used = gap * (slots.length - 1) + (narrow ? 56 : 64);
          for (const { book, marginLeft, tilt } of slots) {
            const dims = getBook3DDimensions('shelf', book.pages, narrow);
            used += marginLeft + (faces[book.id] ? dims.bw + 6 : dims.bd);
            assert.ok(Math.abs(tilt) <= 2);
            if (faces[book.id]) assert.equal(tilt, 0);
          }
          assert.ok(used <= width);
        }
      }
    }
  });

  test('legacy preferences migrate to obsidian, preserve flags and use library fallback for unstyled shelves', () => {
    const prefs = migrateShelfPrefs({ cabinetStyle: 'rail', decorEnabled: false, coverStatusStyle: 'baseline', propStyle: 'aged' });
    assert.equal(prefs.library.finish, 'obsidian');
    assert.equal(prefs.library.decor, false);
    assert.equal(prefs.propStyle, 'aged');
    assert.equal(prefs.coverStatusStyle, 'baseline');
    assert.equal(migrateShelfPrefs({}, 'off').library.decor, false);
    const stored = migrateShelfPrefs({ ...prefs, designs: { old: design, corrupt: {} }, placements });
    assert.deepEqual(stored.placements, placements);
    assert.deepEqual(designFor(stored, 'old'), design);
    assert.equal(designFor(stored, 'corrupt'), stored.library);
    assert.equal(designFor(stored, 'new'), stored.library);
  });

  test('shelf dimensions clamp at both ends, scale down on mobile and render the same book face-out', () => {
    const small = getBook3DDimensions('shelf', 1);
    const large = getBook3DDimensions('shelf', 20000);
    assert.deepEqual([small.bh, small.bd, large.bh, large.bd], [172, 24, 196, 44]);
    assert.ok(getBook3DDimensions('shelf', 1200, true).bh < 174);
    const html = renderToStaticMarkup(React.createElement(Book3D, {
      title: '東京', author: 'Writer', display: 'face', size: 'shelf', pose: 'spine'
    }));
    for (const part of ['face-out', 'cloth-title', 'cloth-author', 'Writer', 'book3d-fore-edge', 'text-orientation:mixed']) {
      assert.ok(html.includes(part), part);
    }
  });

  test('gallery renders passive stickers and plain text outside edit mode', () => {
    const html = renderToStaticMarkup(React.createElement(ShelfTier, {
      design: { ...design, engraving: { ...design.engraving, text: '<script>' } }
    }));
    assert.match(html, /&lt;script&gt;/);
    assert.match(html, /light-fairy_lights/);
    assert.match(html, /placed-sticker/);
    assert.doesNotMatch(html, /movable|<button/);
    assert.doesNotMatch(readFileSync(new URL('../src/views/LibraryView.tsx', import.meta.url), 'utf8'), /64dvh|walnut-plank/);
  });
});
