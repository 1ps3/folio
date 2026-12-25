import { useEffect, useState } from 'react';

export type CabinetStyle = 'recessed' | 'paneled' | 'gallery' | 'rail' | 'original';
export type PropStyle = 'warm' | 'aged' | 'stamped' | 'original';
export type CoverStatusStyle = 'ribbon' | 'baseline';
export type EmptySceneVariant = 'waiting' | 'candle' | 'moth' | 'bookshop';

export interface ShelfPrefs {
  cabinetStyle: CabinetStyle;
  propStyle: PropStyle;
  coverStatusStyle: CoverStatusStyle;
  decorEnabled: boolean;
}

export const DEFAULT_SHELF_PREFS: ShelfPrefs = {
  cabinetStyle: 'recessed',
  propStyle: 'warm',
  coverStatusStyle: 'ribbon',
  decorEnabled: true
};

const STORAGE_KEY = 'folio-shelf-prefs';
const LEGACY_DECOR_KEY = 'folio-shelf-decor';
const EMPTY_SCENE_KEY = 'folio-empty-scene';
const CHANGE_EVENT = 'folio-shelf-prefs-change';

const CABINET_VALUES: readonly CabinetStyle[] = ['recessed', 'paneled', 'gallery', 'rail', 'original'];
const PROP_VALUES: readonly PropStyle[] = ['warm', 'aged', 'stamped', 'original'];
const COVER_STATUS_VALUES: readonly CoverStatusStyle[] = ['ribbon', 'baseline'];
const EMPTY_SCENES: readonly EmptySceneVariant[] = ['waiting', 'candle', 'moth', 'bookshop'];

let fallbackPrefs: ShelfPrefs | null = null;

export function readShelfPrefs(): ShelfPrefs {
  if (fallbackPrefs) return fallbackPrefs;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    const parsed = raw ? (JSON.parse(raw) as Partial<ShelfPrefs>) : {};
    const legacyDecor = window.localStorage.getItem(LEGACY_DECOR_KEY);
    return {
      cabinetStyle: CABINET_VALUES.includes(parsed.cabinetStyle as CabinetStyle)
        ? (parsed.cabinetStyle as CabinetStyle)
        : DEFAULT_SHELF_PREFS.cabinetStyle,
      propStyle: PROP_VALUES.includes(parsed.propStyle as PropStyle)
        ? (parsed.propStyle as PropStyle)
        : DEFAULT_SHELF_PREFS.propStyle,
      coverStatusStyle: COVER_STATUS_VALUES.includes(parsed.coverStatusStyle as CoverStatusStyle)
        ? (parsed.coverStatusStyle as CoverStatusStyle)
        : DEFAULT_SHELF_PREFS.coverStatusStyle,
      decorEnabled:
        typeof parsed.decorEnabled === 'boolean'
          ? parsed.decorEnabled
          : legacyDecor !== null
            ? legacyDecor !== 'off'
            : DEFAULT_SHELF_PREFS.decorEnabled
    };
  } catch {
    return DEFAULT_SHELF_PREFS;
  }
}

export function writeShelfPrefs(patch: Partial<ShelfPrefs>): ShelfPrefs {
  const next: ShelfPrefs = { ...(fallbackPrefs ?? readShelfPrefs()), ...patch };
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    window.localStorage.setItem(LEGACY_DECOR_KEY, next.decorEnabled ? 'on' : 'off');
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
  resetPrefs: () => void;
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
    updatePrefs: (patch) => setPrefs(writeShelfPrefs(patch)),
    resetPrefs: () => setPrefs(writeShelfPrefs(DEFAULT_SHELF_PREFS))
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
