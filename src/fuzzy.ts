// Typo-tolerant fuzzy matching and structured field-prefix parsing for Library & TBR search.

/** Lower case and without accents, so "bronte" finds "Brontë". */
export const plain = (value: string): string =>
  value
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[’ʼ`]/g, "'")
    .trim();

/** Alphanumeric tokens of a string, ignoring punctuation and apostrophes. */
export const words = (value: string): string[] =>
  plain(value)
    .replace(/'/g, '')
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);

/** Normalized digits/X of an ISBN-like string. */
export const cleanIsbn = (value: string): string => value.replace(/[^0-9Xx]/g, '').toUpperCase();

/**
 * Bounded Optimal String Alignment (Damerau-Levenshtein) distance.
 * Handles insertions, deletions, substitutions, and adjacent transpositions ("tolkein" -> "tolkien" = 1).
 */
export function editDistance(a: string, b: string, maxDist = 2): number {
  if (a === b) return 0;
  const alen = a.length;
  const blen = b.length;
  if (Math.abs(alen - blen) > maxDist) return maxDist + 1;
  if (alen === 0) return blen;
  if (blen === 0) return alen;

  let prev2: number[] | null = null;
  let prev = Array.from({ length: blen + 1 }, (_, j) => j);

  for (let i = 1; i <= alen; i++) {
    const cur = new Array<number>(blen + 1);
    cur[0] = i;
    let rowMin = i;
    const ai = a.charCodeAt(i - 1);

    for (let j = 1; j <= blen; j++) {
      const bj = b.charCodeAt(j - 1);
      const cost = ai === bj ? 0 : 1;
      let val = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
      if (prev2 && i > 1 && j > 1 && ai === b.charCodeAt(j - 2) && a.charCodeAt(i - 2) === bj) {
        const trans = prev2[j - 2] + 1;
        if (trans < val) val = trans;
      }
      cur[j] = val;
      if (val < rowMin) rowMin = val;
    }

    if (rowMin > maxDist) return maxDist + 1;
    prev2 = prev;
    prev = cur;
  }

  return prev[blen];
}

/** Typo budget for one query token. Pure numbers and short words require exact or prefix matches. */
export function maxEditsFor(token: string): number {
  if (!token || token.length < 4 || /^\d+$/.test(token)) return 0;
  return token.length >= 7 ? 2 : 1;
}

export interface TokenMatch {
  score: number;
  exact: boolean;
}

/** Scores a single normalized token against one normalized field. */
export function matchTokenInField(token: string, fieldPlain: string, fieldWords: string[]): TokenMatch {
  if (!token || !fieldPlain) return { score: 0, exact: false };

  let bestScore = 0;
  let bestExact = false;

  for (const w of fieldWords) {
    if (w === token) return { score: 100, exact: true };
    if (w.startsWith(token)) {
      const s = 84 + Math.min(10, Math.round((token.length / w.length) * 10));
      if (s > bestScore) {
        bestScore = s;
        bestExact = true;
      }
    }
  }

  if (bestScore === 0 && fieldPlain.includes(token)) {
    bestScore = 72;
    bestExact = true;
  }

  const maxDist = maxEditsFor(token);
  if (maxDist > 0 && bestScore < 72) {
    for (const w of fieldWords) {
      const d = editDistance(token, w, maxDist);
      if (d <= maxDist) {
        const s = d === 1 ? 56 : 36;
        if (s > bestScore) {
          bestScore = s;
          bestExact = false;
        }
        continue;
      }
      if (token.length >= 5 && w.length > token.length + 1 && (token[0] === w[0] || token.length >= 6)) {
        const p1 = editDistance(token, w.slice(0, token.length), 1);
        const p2 = p1 > 1 ? editDistance(token, w.slice(0, token.length + 1), 1) : p1;
        if (Math.min(p1, p2) <= 1 && 44 > bestScore) {
          bestScore = 44;
          bestExact = false;
        }
      }
    }
  }

  return { score: bestScore, exact: bestExact };
}

export interface WeightedField {
  value: string;
  weight?: number;
}

/** Scores a query string against weighted fields. Every query token must match at least one field. */
export function scoreQueryAgainstFields(query: string, weightedFields: WeightedField[]): number {
  const qPlain = plain(query);
  const qTokens = words(query);
  if (qTokens.length === 0) return 1;

  const prepared = weightedFields
    .filter((f) => Boolean(f.value))
    .map((f) => ({
      weight: f.weight ?? 1,
      plain: plain(f.value),
      words: words(f.value)
    }));

  if (prepared.length === 0) return 0;

  let total = 0;
  for (const token of qTokens) {
    let best = 0;
    for (const field of prepared) {
      const weighted = matchTokenInField(token, field.plain, field.words).score * field.weight;
      if (weighted > best) best = weighted;
    }
    if (best === 0) return 0;
    total += best;
  }

  if (qTokens.length > 1) {
    for (const field of prepared) {
      if (field.plain === qPlain) {
        total += 45 * field.weight;
        break;
      }
      if (field.plain.includes(qPlain)) {
        total += 25 * field.weight;
        break;
      }
    }
  } else {
    for (const field of prepared) {
      if (field.plain === qPlain) {
        total += 35 * field.weight;
        break;
      }
    }
  }

  return total / qTokens.length;
}

export type FieldFilterKey =
  | 'author'
  | 'title'
  | 'tag'
  | 'series'
  | 'status'
  | 'lent'
  | 'year'
  | 'isbn'
  | 'note'
  | 'shelf';

const FIELD_ALIASES: Record<string, FieldFilterKey> = {
  author: 'author',
  by: 'author',
  title: 'title',
  tag: 'tag',
  tags: 'tag',
  series: 'series',
  status: 'status',
  is: 'status',
  lent: 'lent',
  borrower: 'lent',
  year: 'year',
  isbn: 'isbn',
  note: 'note',
  notes: 'note',
  marginalia: 'note',
  shelf: 'shelf',
  room: 'shelf'
};

export interface ParsedSearchQuery {
  filters: Array<{ field: FieldFilterKey; value: string }>;
  freeText: string;
}

/**
 * Splits a search box string into recognized `field:value` filters (including quoted values
 * like `author:"jane austen"`) and remaining free-text terms. Unrecognized prefixes such as
 * `Dune: Messiah` stay in `freeText`.
 */
export function parseSearchQuery(raw: string): ParsedSearchQuery {
  const filters: Array<{ field: FieldFilterKey; value: string }> = [];
  const freeParts: string[] = [];

  const pattern = /([a-zA-Z]+):(?:"([^"]*)"|'([^']*)'|(\S*))|"([^"]+)"|'([^']+)'|(\S+)/g;
  for (const match of raw.matchAll(pattern)) {
    const rawKey = match[1];
    if (rawKey) {
      const canonical = FIELD_ALIASES[rawKey.toLowerCase()];
      const val = (match[2] ?? match[3] ?? match[4] ?? '').trim();
      if (canonical) {
        // Ignore an incomplete prefix like "author:" while the user is still typing.
        if (val) filters.push({ field: canonical, value: val });
      } else {
        freeParts.push(match[0]);
      }
    } else {
      freeParts.push((match[5] ?? match[6] ?? match[7] ?? '').trim());
    }
  }

  return { filters, freeText: freeParts.filter(Boolean).join(' ') };
}
