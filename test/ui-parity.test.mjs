// UI parity regression tests: zero native <select> elements under src/,
// FolioSelect accessibility/portal/Escape contract, NowReadingPill CTA behavior
// & App wiring, and unified rosewood .folio-eyebrow / .folio-page-header parity.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';

const ROOT_DIR = path.resolve(import.meta.dirname, '..');
const SRC_DIR = path.join(ROOT_DIR, 'src');

function readRel(relPath) {
  return fs.readFileSync(path.join(ROOT_DIR, relPath), 'utf8');
}

function listTsFiles(dir) {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...listTsFiles(full));
    } else if (entry.isFile() && /\.(ts|tsx)$/.test(entry.name)) {
      results.push(full);
    }
  }
  return results.sort();
}

/**
 * Extracts the JS body of `export function <fnName>(...)` from a TS/TSX file
 * without requiring Node TS-stripping flags (works identically on Node 22.13 and 24+).
 */
function extractExportedFunctionBody(source, fnName) {
  const sigRe = new RegExp(`export\\s+function\\s+${fnName}\\s*\\(`);
  const match = sigRe.exec(source);
  assert.ok(match, `expected export function ${fnName}(...) to exist`);

  let i = match.index + match[0].length;
  let parenDepth = 1;
  while (i < source.length && parenDepth > 0) {
    const ch = source[i];
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      i++;
      while (i < source.length && source[i] !== quote) {
        if (source[i] === '\\') i++;
        i++;
      }
    } else if (ch === '(') {
      parenDepth++;
    } else if (ch === ')') {
      parenDepth--;
    }
    i++;
  }
  assert.equal(parenDepth, 0, `unbalanced parameter list for ${fnName}`);

  const openBrace = source.indexOf('{', i);
  assert.ok(openBrace !== -1, `missing body brace for ${fnName}`);

  let braceDepth = 1;
  let j = openBrace + 1;
  while (j < source.length && braceDepth > 0) {
    const ch = source[j];
    const next = source[j + 1];
    if (ch === '/' && next === '/') {
      j += 2;
      while (j < source.length && source[j] !== '\n') j++;
      continue;
    }
    if (ch === '/' && next === '*') {
      j += 2;
      while (j < source.length && !(source[j] === '*' && source[j + 1] === '/')) j++;
      j += 2;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      j++;
      while (j < source.length && source[j] !== quote) {
        if (source[j] === '\\') j++;
        j++;
      }
      j++;
      continue;
    }
    if (ch === '{') braceDepth++;
    else if (ch === '}') braceDepth--;
    j++;
  }
  assert.equal(braceDepth, 0, `unbalanced body braces for ${fnName}`);
  return source.slice(openBrace + 1, j - 1);
}

describe('FolioSelect migration and zero raw <select> elements', () => {
  test('zero raw <select> elements remain anywhere under src/**/*.{ts,tsx}', () => {
    const files = listTsFiles(SRC_DIR);
    assert.ok(files.length > 0, 'src/ contains TypeScript source files');

    const offenders = [];
    for (const file of files) {
      const text = fs.readFileSync(file, 'utf8');
      if (/<select\b/i.test(text)) {
        offenders.push(path.relative(ROOT_DIR, file));
      }
    }
    assert.deepEqual(offenders, [], `raw <select> found in: ${offenders.join(', ')}`);
  });

  test('FolioSelect exports required symbols and implements ARIA, portal, and capture-phase Escape contract', () => {
    const folioSelectPath = path.join(ROOT_DIR, 'src/components/FolioSelect.tsx');
    assert.equal(fs.existsSync(folioSelectPath), true, 'src/components/FolioSelect.tsx exists');
    const source = fs.readFileSync(folioSelectPath, 'utf8');

    for (const expected of [
      'export interface FolioSelectOption',
      'export interface FolioSelectProps',
      'export const FolioSelect',
      'createPortal',
      'type="button"',
      'role="combobox"',
      'aria-haspopup="listbox"',
      'aria-expanded={open}',
      'role="listbox"',
      'data-folio-select-listbox="true"',
      'role="option"',
      'aria-selected={isSelected}'
    ]) {
      assert.ok(source.includes(expected), `FolioSelect.tsx must contain: ${expected}`);
    }

    // Capture-phase Escape handler prevents closing parent modals when dismissing the dropdown
    assert.match(
      source,
      /window\.addEventListener\(\s*['"]keydown['"]\s*,\s*onCaptureKeyDown\s*,\s*true\s*\)/,
      'FolioSelect registers capture-phase window keydown listener'
    );
    assert.match(
      source,
      /e\.key\s*!==\s*['"]Escape['"]|e\.key\s*===\s*['"]Escape['"]/,
      'FolioSelect handles Escape in capture-phase keydown listener'
    );
    assert.ok(source.includes('e.preventDefault()'), 'Escape handler calls preventDefault()');
    assert.ok(source.includes('e.stopPropagation()'), 'Escape handler calls stopPropagation()');
  });

  test('FolioSelect is used across all migrated components and views, with modal Escape guards intact', () => {
    const migratedFiles = [
      'src/components/AddBookForm.tsx',
      'src/components/BatchBar.tsx',
      'src/components/ClubModals.tsx',
      'src/components/EditBookSheet.tsx',
      'src/components/ShareToClubModal.tsx',
      'src/views/LibraryView.tsx',
      'src/views/LedgerView.tsx',
      'src/views/ClubView.tsx',
      'src/views/DigView.tsx',
      'src/views/AddView.tsx',
      'src/views/DirectoriesView.tsx'
    ];

    for (const rel of migratedFiles) {
      const source = readRel(rel);
      assert.match(source, /import\s+\{[^}]*\bFolioSelect\b[^}]*\}\s+from\s+['"][^'"]*FolioSelect['"]/, `${rel} imports FolioSelect`);
      assert.ok(source.includes('<FolioSelect'), `${rel} renders <FolioSelect`);
      assert.equal(/<select\b/i.test(source), false, `${rel} contains no raw <select>`);
    }

    for (const modalRel of [
      'src/components/ShareToClubModal.tsx',
      'src/components/EditBookSheet.tsx',
      'src/components/ClubModals.tsx',
      'src/views/DigView.tsx'
    ]) {
      const source = readRel(modalRel);
      assert.ok(
        source.includes('[data-folio-select-listbox]'),
        `${modalRel} guards Escape against open [data-folio-select-listbox]`
      );
    }
  });
});

describe('NowReadingPill CTA behavior and App.tsx wiring', () => {
  const formatSource = readRel('src/format.ts');
  const pillSource = readRel('src/components/NowReadingPill.tsx');
  const fileKind = new Function('book', extractExportedFunctionBody(formatSource, 'fileKind'));
  const nowReadingCta = new Function('fileKind', 'book', extractExportedFunctionBody(pillSource, 'nowReadingCta')).bind(
    null,
    fileKind
  );

  test('nowReadingCta covers fileless, EPUB continue/read/finished, and PDF continue/read cases', () => {
    // Fileless book (including seeded demo books with reading_progress > 0 like Dracula at 82%) -> Find
    assert.deepEqual(
      nowReadingCta({ epub_path: '', reading_progress: 82, reading_status: 'reading' }),
      { kind: 'find', label: 'Find', isPdf: false }
    );
    assert.deepEqual(
      nowReadingCta({ epub_path: '', reading_progress: 0, reading_status: 'unread' }),
      { kind: 'find', label: 'Find', isPdf: false }
    );

    // EPUB with progress > 0 & not finished -> Continue
    assert.deepEqual(
      nowReadingCta({ epub_path: 'bk-1.epub', reading_progress: 45, reading_status: 'reading' }),
      { kind: 'continue', label: 'Continue', isPdf: false }
    );
    assert.deepEqual(
      nowReadingCta({ epub_path: 'bk-1.epub', reading_progress: 12, reading_status: 'unread' }),
      { kind: 'continue', label: 'Continue', isPdf: false }
    );

    // EPUB with progress 0 -> Read
    assert.deepEqual(
      nowReadingCta({ epub_path: 'bk-1.epub', reading_progress: 0, reading_status: 'reading' }),
      { kind: 'read', label: 'Read', isPdf: false }
    );
    assert.deepEqual(
      nowReadingCta({ epub_path: 'bk-1.epub', reading_progress: 0, reading_status: 'unread' }),
      { kind: 'read', label: 'Read', isPdf: false }
    );

    // EPUB finished with progress 100 -> Read
    assert.deepEqual(
      nowReadingCta({ epub_path: 'bk-1.epub', reading_progress: 100, reading_status: 'finished' }),
      { kind: 'read', label: 'Read', isPdf: false }
    );

    // PDF with progress > 0 -> Continue + isPdf: true
    assert.deepEqual(
      nowReadingCta({ epub_path: 'bk-2.pdf', reading_progress: 35, reading_status: 'reading' }),
      { kind: 'continue', label: 'Continue', isPdf: true }
    );

    // PDF with progress 0 or finished -> Read + isPdf: true (case-insensitive extension)
    assert.deepEqual(
      nowReadingCta({ epub_path: 'bk-2.PDF', reading_progress: 0, reading_status: 'unread' }),
      { kind: 'read', label: 'Read', isPdf: true }
    );
    assert.deepEqual(
      nowReadingCta({ epub_path: 'bk-2.pdf', reading_progress: 100, reading_status: 'finished' }),
      { kind: 'read', label: 'Read', isPdf: true }
    );
  });

  test('NowReadingPill renders Find/PDF/EPUB CTA in both pill and popover, and App.tsx passes onFind', () => {
    const findBranches = pillSource.match(/cta\.kind === 'find'/g) || [];
    const pdfBranches = pillSource.match(/cta\.isPdf/g) || [];
    const onFindCalls = pillSource.match(/onFind\(book\)/g) || [];
    assert.equal(findBranches.length, 2, 'Find CTA rendered in both floating pill and details popover');
    assert.equal(pdfBranches.length, 2, 'PDF inline link CTA rendered in both floating pill and details popover');
    assert.equal(onFindCalls.length, 2, 'onFind(book) wired in both floating pill and details popover');

    const appSource = readRel('src/App.tsx');
    const pillJsxMatch = appSource.match(/<NowReadingPill\b[\s\S]*?\/>/);
    assert.ok(pillJsxMatch, 'App.tsx renders <NowReadingPill ... />');
    assert.match(pillJsxMatch[0], /\bonFind=\{[^}]+\}/, 'App.tsx passes onFind prop to <NowReadingPill />');
    assert.match(pillJsxMatch[0], /\bonRead=\{[^}]+\}/, 'App.tsx passes onRead prop to <NowReadingPill />');
  });
});

describe('Unified rosewood .folio-eyebrow and page header parity across all 8 views', () => {
  test('src/index.css defines --accent rosewood pink and colors .folio-eyebrow with var(--accent)', () => {
    const css = readRel('src/index.css');
    assert.match(css, /--accent:\s*#e2729b\s*;/i, '--accent is rosewood pink #e2729b');

    const eyebrowBlock = css.match(/\.folio-eyebrow\s*\{[^}]*\}/);
    assert.ok(eyebrowBlock, '.folio-eyebrow rule exists in src/index.css');
    assert.match(eyebrowBlock[0], /color:\s*var\(--accent\)\s*;/, '.folio-eyebrow uses color: var(--accent)');

    for (const selector of ['.folio-page', '.folio-page-header', '.folio-eyebrow', '.folio-page-title']) {
      assert.ok(css.includes(selector), `src/index.css defines ${selector}`);
    }
  });

  test('all 8 views share .folio-page, .folio-page-header, .folio-eyebrow, and .folio-page-title', () => {
    const views = [
      'src/views/JournalView.tsx',
      'src/views/LibraryView.tsx',
      'src/views/DigView.tsx',
      'src/views/TbrView.tsx',
      'src/views/LedgerView.tsx',
      'src/views/AddView.tsx',
      'src/views/DirectoriesView.tsx',
      'src/views/ClubView.tsx'
    ];

    for (const rel of views) {
      const source = readRel(rel);
      for (const cls of ['folio-page', 'folio-page-header', 'folio-eyebrow', 'folio-page-title']) {
        const re = new RegExp(`className="[^"]*\\b${cls}\\b`);
        assert.match(source, re, `${rel} must use .${cls}`);
      }
    }

    // ClubView covers all 4 subtab rosewood eyebrows and uses unvoteClubPoll + aria-pressed
    const clubSource = readRel('src/views/ClubView.tsx');
    for (const label of ['BOOK CLUB · HOME', 'BOOK CLUB · CHAT', 'BOOK CLUB · POLLS', 'BOOK CLUB · COPIES']) {
      assert.ok(clubSource.includes(label), `ClubView.tsx includes single-line subtab eyebrow: ${label}`);
    }
    assert.ok(clubSource.includes('api.unvoteClubPoll'), 'ClubView.tsx calls api.unvoteClubPoll');
    assert.ok(clubSource.includes('aria-pressed={isMyVote}'), 'ClubView.tsx sets aria-pressed on poll option vote buttons');
  });
});

describe('Mobile web layout polish & parity contracts (Waves 1-3)', () => {
  test('JournalView routes its primary reading action through shared nowReadingCta', () => {
    const journal = readRel('src/views/JournalView.tsx');
    assert.match(journal, /import\s+\{[^}]*\bnowReadingCta\b[^}]*\}\s+from\s+['"]\.\.\/components\/NowReadingPill['"]/);
    assert.ok(journal.includes('nowReadingCta(book)'), 'JournalView calls nowReadingCta(book)');
  });

  test('FolioSelect uses visualViewport and 16px/44px coarse-pointer rules, and AddBookModal guards Escape', () => {
    const selectSrc = readRel('src/components/FolioSelect.tsx');
    assert.ok(selectSrc.includes('window.visualViewport'), 'FolioSelect measures via window.visualViewport');
    assert.ok(selectSrc.includes('folio-select-trigger'), 'FolioSelect tags trigger with .folio-select-trigger');
    assert.ok(selectSrc.includes('folio-select-option'), 'FolioSelect tags options with .folio-select-option');

    const css = readRel('src/index.css');
    assert.match(css, /\.folio-select-trigger\s*\{[\s\S]*?font-size:\s*16px/m);
    assert.match(css, /\.folio-select-trigger,\s*\.folio-select-option\s*\{[\s\S]*?min-height:\s*44px/m);

    const addModal = readRel('src/components/AddBookModal.tsx');
    assert.ok(
      addModal.includes('[data-folio-select-listbox]'),
      'AddBookModal guards Escape against open [data-folio-select-listbox]'
    );
  });

  test('html/body never set overflow: hidden and App uses flex h-dvh shell without hardcoded 116px height', () => {
    const css = readRel('src/index.css');
    const htmlBodyBlock = css.match(/html,\s*body\s*\{[^}]*\}/);
    assert.ok(htmlBodyBlock, 'html, body rule exists in src/index.css');
    const stripped = htmlBodyBlock[0].replace(/\/\*[\s\S]*?\*\//g, '');
    assert.equal(/overflow(?:-[xy])?\s*:\s*hidden\b/i.test(stripped), false, 'html/body must not set overflow: hidden');
    assert.match(stripped, /overflow-x:\s*clip\s*;/, 'html/body keeps overflow-x: clip');

    const app = readRel('src/App.tsx');
    assert.equal(app.includes('116px'), false, 'App.tsx removes hardcoded 116px Library height');
    assert.equal(app.includes('min-h-screen'), false, 'App.tsx uses min-h-dvh instead of min-h-screen');
    assert.ok(app.includes('h-dvh flex flex-col'), 'App.tsx uses a real flex h-dvh viewport shell for Library canvas');
  });

  test('SpaceSwitcher exposes Reading Ledger entry and outside-tap listeners use pointerdown', () => {
    const switcher = readRel('src/components/SpaceSwitcher.tsx');
    assert.ok(switcher.includes('Reading Ledger'), 'SpaceSwitcher includes Reading Ledger quick entry');
    for (const rel of [
      'src/components/SpaceSwitcher.tsx',
      'src/views/DigView.tsx',
      'src/views/JournalView.tsx',
      'src/components/NowReadingPill.tsx'
    ]) {
      const src = readRel(rel);
      assert.ok(src.includes("addEventListener('pointerdown'"), `${rel} uses pointerdown for outside-tap dismissal`);
    }
  });

  test('post-implementation review fixes: tablet panel docking, exact width reframing, independent short-vp, ReaderSheet safe areas, FolioSelect flipAbove clamp, and md:/coarse touch targets', () => {
    // 1. libraryCreator.css docks .fc-panel cleanly below .fc-tools at 768-910px
    const creatorCss = readRel('src/styles/libraryCreator.css');
    const tabletBlock = creatorCss.match(/@media\s*\(min-width:\s*768px\)\s*and\s*\(max-width:\s*910px\)\s*\{[\s\S]*?\n\}/);
    assert.ok(tabletBlock, '768-910px tablet media block exists in libraryCreator.css');
    assert.match(tabletBlock[0], /\.fc-root\s+\.fc-panel\s*\{[^}]*top:\s*13\dpx/, '.fc-panel docks below .fc-tools at 768-910px');

    // 2. RoomCanvas uses exact width comparison (no widthBucket) and tracks initial activeShelf focus
    const roomCanvas = readRel('src/components/creator/RoomCanvas.tsx');
    assert.equal(roomCanvas.includes('widthBucket'), false, 'RoomCanvas removes coarse widthBucket');
    assert.ok(roomCanvas.includes('prevSizeWRef.current !== size.w'), 'RoomCanvas compares exact prevSizeWRef.current !== size.w');
    assert.ok(roomCanvas.includes('initialActiveFocusedRef'), 'RoomCanvas tracks initial activeShelf focus');
    assert.ok(roomCanvas.includes('userInteractedRef'), 'RoomCanvas tracks manual pan/zoom before async activeShelf focus');

    // 3. LibraryCreator tracks shortViewport independently and includes catalogue in ResizeObserver & focus effects
    const libraryCreator = readRel('src/views/LibraryCreator.tsx');
    assert.ok(libraryCreator.includes('syncShortViewport'), 'LibraryCreator tracks shortViewport in an independent effect');
    assert.ok(
      libraryCreator.includes("visualViewport?.addEventListener('scroll', syncShortViewport)"),
      'shortViewport effect listens to visualViewport scroll'
    );
    assert.match(
      libraryCreator,
      /\[catalogue,\s*ready,\s*panel,\s*selected\?\.id/,
      'ResizeObserver effect depends on catalogue and ready'
    );
    assert.match(
      libraryCreator,
      /\[catalogue,\s*ready,\s*panel,\s*measurePanelInset\]/,
      'focusin/focusout effect depends on catalogue and ready'
    );

    // 4. ReaderSheet preserves env(safe-area-inset-*) across sm: on header, footer, and scroll article
    const reader = readRel('src/components/ReaderSheet.tsx');
    assert.equal(reader.includes('sm:p-3'), false, 'ReaderSheet does not clobber safe-area insets with sm:p-3');
    assert.equal(reader.includes('sm:py-3'), false, 'ReaderSheet does not clobber safe-area insets with sm:py-3');
    assert.equal(reader.includes('sm:px-10'), false, 'ReaderSheet does not clobber safe-area insets with sm:px-10');
    assert.ok(
      reader.includes('sm:pl-[max(2.5rem,env(safe-area-inset-left,0px))]'),
      'ReaderSheet scroll article preserves safe-area-inset-left at sm:'
    );

    // 5. FolioSelect flipAbove maxHeight uses clamped bottom
    const selectSrc = readRel('src/components/FolioSelect.tsx');
    assert.ok(
      selectSrc.includes('Math.floor(layoutH - bottom - (vpTop + edgePad))'),
      'FolioSelect flipAbove maxHeight derives from clamped bottom'
    );

    // 6. Zero sm: touch-target shrinking resets remain and coarse-pointer utilities exist
    const css = readRel('src/index.css');
    assert.ok(css.includes('.touch-target'), 'src/index.css defines .touch-target');
    assert.ok(css.includes('.touch-target-sq'), 'src/index.css defines .touch-target-sq');
    const pill = readRel('src/components/NowReadingPill.tsx');
    assert.ok(pill.includes('touch-target-sq'), 'NowReadingPill tags icon buttons with touch-target-sq');
    assert.ok(pill.includes('touch-target'), 'NowReadingPill tags action buttons with touch-target');

    const touchFiles = [
      'src/components/ReaderSheet.tsx',
      'src/views/ClubView.tsx',
      'src/views/JournalView.tsx',
      'src/views/DigView.tsx',
      'src/views/TbrView.tsx',
      'src/views/LedgerView.tsx',
      'src/components/EditBookSheet.tsx',
      'src/components/AddBookModal.tsx',
      'src/components/AddBookForm.tsx',
      'src/components/ClubModals.tsx',
      'src/components/ShareToClubModal.tsx',
      'src/views/DirectoriesView.tsx',
      'src/components/DigTabs.tsx',
      'src/components/ResultActions.tsx',
      'src/views/AddView.tsx'
    ];
    for (const rel of touchFiles) {
      const src = readRel(rel);
      assert.equal(
        /(?:min-h-11|h-11|w-11|min-w-11)[^"]*sm:(?:min-h-0|min-h-[0-9]|h-[0-9]|h-\[|w-[0-9]|w-\[|min-w-0|min-w-[0-9])/.test(src),
        false,
        `${rel} must not shrink 44px touch targets at sm: (use md: + touch-target utilities)`
      );
    }
  });
});
