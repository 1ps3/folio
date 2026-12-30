import { useEffect, useState } from 'react';

import { DEFAULT_DESIGN, validateDesign } from './lib/shelfExport.ts';
import type { BookPlacement, ShelfDesign } from './lib/shelfExport.ts';

export type PropStyle = 'warm' | 'aged' | 'stamped' | 'original';
export type CoverStatusStyle = 'ribbon' | 'baseline';
export type EmptySceneVariant = 'waiting' | 'candle' | 'moth' | 'bookshop';

export interface ShelfPrefs {
  library: ShelfDesign;
  designs: Record<string, ShelfDesign>;
  placements: Record<string, BookPlacement>;
  propStyle: PropStyle;
  coverStatusStyle: CoverStatusStyle;
}

export const DEFAULT_SHELF_PREFS: ShelfPrefs = {
  library: DEFAULT_DESIGN,
  designs: {},
  placements: {},
  propStyle: 'warm',
  coverStatusStyle: 'ribbon'
};

const STORAGE_KEY = 'folio-shelf-prefs';
const LEGACY_DECOR_KEY = 'folio-shelf-decor';
const EMPTY_SCENE_KEY = 'folio-empty-scene';
const CHANGE_EVENT = 'folio-shelf-prefs-change';

const PROP_VALUES: readonly PropStyle[] = ['warm', 'aged', 'stamped', 'original'];
const COVER_STATUS_VALUES: readonly CoverStatusStyle[] = ['ribbon', 'baseline'];
const EMPTY_SCENES: readonly EmptySceneVariant[] = ['waiting', 'candle', 'moth', 'bookshop'];

let fallbackPrefs: ShelfPrefs | null = null;

export function migrateShelfPrefs(input: unknown, legacyDecor: string | null = null): ShelfPrefs {
  const old = (input ?? {}) as Partial<ShelfPrefs> & { decorEnabled?: boolean };
  const prefs: ShelfPrefs = {
    library: {
      ...DEFAULT_DESIGN,
      decor: typeof old.decorEnabled === 'boolean' ? old.decorEnabled : legacyDecor !== 'off'
    },
    designs: {},
    placements: {},
    propStyle: old.propStyle && PROP_VALUES.includes(old.propStyle) ? old.propStyle : DEFAULT_SHELF_PREFS.propStyle,
    coverStatusStyle: old.coverStatusStyle && COVER_STATUS_VALUES.includes(old.coverStatusStyle)
      ? old.coverStatusStyle : DEFAULT_SHELF_PREFS.coverStatusStyle
  };
  if (old.library) {
    try { prefs.library = validateDesign(old.library); } catch { /* Keep migrated defaults. */ }
  }
  for (const [id, value] of Object.entries(old.designs ?? {})) {
    if (id === '__proto__') continue;
    try { prefs.designs[id] = validateDesign(value); } catch { /* Ignore just this damaged override. */ }
  }
  for (const [id, p] of Object.entries(old.placements ?? {})) {
    if (id !== '__proto__' && (p?.display === 'face' || p?.display === 'spine') &&
        (p.lean_deg === null || (Number.isFinite(p.lean_deg) && Math.abs(p.lean_deg) <= 3.5))) {
      prefs.placements[id] = { display: p.display, lean_deg: p.lean_deg };
    }
  }
  return prefs;
}

export function designFor(prefs: ShelfPrefs, id: string): ShelfDesign {
  return Object.hasOwn(prefs.designs, id) ? prefs.designs[id] : prefs.library;
}

export function readShelfPrefs(): ShelfPrefs {
  if (fallbackPrefs) return fallbackPrefs;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    return migrateShelfPrefs(raw ? JSON.parse(raw) : {}, window.localStorage.getItem(LEGACY_DECOR_KEY));
  } catch {
    return DEFAULT_SHELF_PREFS;
  }
}

export function writeShelfPrefs(patch: Partial<ShelfPrefs>): ShelfPrefs {
  const next: ShelfPrefs = { ...(fallbackPrefs ?? readShelfPrefs()), ...patch };
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    window.localStorage.setItem(LEGACY_DECOR_KEY, next.library.decor ? 'on' : 'off');
    fallbackPrefs = null;
  } catch {
    // Storage unavailable; keep updated prefs in memory for this session.
    fallbackPrefs = next;
  }
  window.dispatchEvent(new CustomEvent(CHANGE_EVENT, { detail: next }));
  return next;
}

export function useShelfPrefs(): {
  prefs: ShelfPrefs;
  updatePrefs: (patch: Partial<ShelfPrefs>) => void;
} {
  const [prefs, setPrefs] = useState<ShelfPrefs>(readShelfPrefs);

  useEffect(() => {
    const sync = (e: Event) => {
      const detail = (e as CustomEvent<ShelfPrefs>).detail;
      setPrefs(detail ?? readShelfPrefs());
    };
    window.addEventListener(CHANGE_EVENT, sync);
    return () => window.removeEventListener(CHANGE_EVENT, sync);
  }, []);

  return {
    prefs,
    updatePrefs: (patch) => setPrefs(writeShelfPrefs(patch))
  };
}

/** Randomly assigns one of the 4 empty-shelf scenes per user and remembers it. */
export function getUserEmptyScene(): EmptySceneVariant {
  try {
    const saved = window.localStorage.getItem(EMPTY_SCENE_KEY);
    if (saved && EMPTY_SCENES.includes(saved as EmptySceneVariant)) {
      return saved as EmptySceneVariant;
    }
    const picked = EMPTY_SCENES[Math.floor(Math.random() * EMPTY_SCENES.length)];
    window.localStorage.setItem(EMPTY_SCENE_KEY, picked);
    return picked;
  } catch {
    return EMPTY_SCENES[Math.floor(Math.random() * EMPTY_SCENES.length)];
  }
}
