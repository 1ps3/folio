// Typo-tolerant fuzzy matching, query prefix parsing, and result ranking for search.

/** Lower case and without accents, so "bronte" matches "Brontë". */
export function plain(value) {
  return String(value ?? '')
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[’ʼ`]/g, "'")
    .trim();
}

/** Alphanumeric tokens of a string, ignoring punctuation and apostrophes. */
export function words(value) {
  return plain(value)
    .replace(/'/g, '')
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

/** Normalized digits/X of an ISBN-like string. */
export function cleanIsbn(value) {
  return String(value ?? '').replace(/[^0-9Xx]/g, '').toUpperCase();
}

/**
 * Bounded Optimal String Alignment (Damerau-Levenshtein) distance.
 * Counts insertions, deletions, substitutions, and adjacent transpositions ("tolkein" -> "tolkien" = 1).
 * Returns `maxDist + 1` as soon as the distance is known to exceed `maxDist`.
 */
export function editDistance(a, b, maxDist = 2) {
  if (a === b) return 0;
  const alen = a.length;
  const blen = b.length;
  if (Math.abs(alen - blen) > maxDist) return maxDist + 1;
  if (alen === 0) return blen;
  if (blen === 0) return alen;

  let prev2 = null;
  let prev = new Array(blen + 1);
  for (let j = 0; j <= blen; j++) prev[j] = j;

  for (let i = 1; i <= alen; i++) {
    const cur = new Array(blen + 1);
    cur[0] = i;
    let rowMin = i;
    const ai = a.charCodeAt(i - 1);

    for (let j = 1; j <= blen; j++) {
      const bj = b.charCodeAt(j - 1);
      const cost = ai === bj ? 0 : 1;
      let val = Math.min(
        prev[j] + 1,
        cur[j - 1] + 1,
        prev[j - 1] + cost
      );
      if (
        prev2 &&
        i > 1 &&
        j > 1 &&
        ai === b.charCodeAt(j - 2) &&
        a.charCodeAt(i - 2) === bj
      ) {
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

/** Typo budget for a single query token. Pure numbers and short words require exact/prefix hits. */
export function maxEditsFor(token) {
  if (!token || token.length < 4 || /^\d+$/.test(token)) return 0;
  return token.length >= 7 ? 2 : 1;
}

/**
 * Scores a single normalized query token against one normalized field.
 * Returns { score, exact, matchedWord } where score === 0 means no match.
 */
export function matchTokenInField(token, fieldPlain, fieldWords) {
  if (!token || !fieldPlain) return { score: 0, exact: false, matchedWord: '' };

  let bestScore = 0;
  let bestExact = false;
  let bestWord = '';

  for (const w of fieldWords) {
    if (w === token) {
      return { score: 100, exact: true, matchedWord: w };
    }
    if (w.startsWith(token)) {
      const s = 84 + Math.min(10, Math.round((token.length / w.length) * 10));
      if (s > bestScore) {
        bestScore = s;
        bestExact = true;
        bestWord = w;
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
      // Full-word edit distance
      const d = editDistance(token, w, maxDist);
      if (d <= maxDist) {
        const s = d === 1 ? 56 : 36;
        if (s > bestScore) {
          bestScore = s;
          bestExact = false;
          bestWord = w;
        }
        continue;
      }
      // Prefix-typo match for longer words (e.g. "franekn" -> "frankenstein", "dostoyev" -> "dostoevsky")
      if (token.length >= 5 && w.length > token.length + 1 && (token[0] === w[0] || token.length >= 6)) {
        const p1 = editDistance(token, w.slice(0, token.length), 1);
        const p2 = p1 > 1 ? editDistance(token, w.slice(0, token.length + 1), 1) : p1;
        const p = Math.min(p1, p2);
        if (p <= 1) {
          const s = 44;
          if (s > bestScore) {
            bestScore = s;
            bestExact = false;
            bestWord = w;
          }
        }
      }
    }
  }

  return { score: bestScore, exact: bestExact, matchedWord: bestWord };
}

/**
 * Scores a query string against weighted fields: [{ value, weight }].
 * Every query token must match at least one field.
 * Returns { score, exact } where score === 0 means the item did not match.
 */
export function scoreQueryAgainstFields(query, weightedFields) {
  const qPlain = plain(query);
  const qTokens = words(query);
  if (qTokens.length === 0) return { score: 1, exact: true };

  const prepared = weightedFields
    .filter((f) => f && f.value)
    .map((f) => ({
      weight: f.weight ?? 1,
      plain: plain(f.value),
      words: words(f.value)
    }));

  if (prepared.length === 0) return { score: 0, exact: false };

  let total = 0;
  let allExact = true;

  for (const token of qTokens) {
    let best = 0;
    let tokenExact = false;
    for (const field of prepared) {
      const m = matchTokenInField(token, field.plain, field.words);
      const weighted = m.score * field.weight;
      if (weighted > best) {
        best = weighted;
        tokenExact = m.exact;
      }
    }
    if (best === 0) return { score: 0, exact: false };
    total += best;
    if (!tokenExact) allExact = false;
  }

  // Phrase bonus when a single field contains the full query text cleanly.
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

  return { score: total / qTokens.length, exact: allExact };
}

/** Valid Dig search scopes. */
export const SEARCH_SCOPES = new Set(['all', 'title', 'author', 'isbn']);

export function normalizeScope(raw) {
  const s = String(raw ?? 'all').trim().toLowerCase();
  return SEARCH_SCOPES.has(s) ? s : 'all';
}

/**
 * Extracts an inline scope prefix from a Dig query when scope is 'all',
 * e.g. `author:Jane Austen` -> { scope: 'author', query: 'Jane Austen' }.
 */
export function extractDigScope(rawQuery, rawScope = 'all') {
  const trimmed = String(rawQuery ?? '').trim().slice(0, 200);
  const scope = normalizeScope(rawScope);
  if (scope !== 'all' || !trimmed) return { scope, query: trimmed };

  const match = /^(author|by|title|isbn)\s*:\s*(.+)$/i.exec(trimmed);
  if (!match) return { scope: 'all', query: trimmed };
  const key = match[1].toLowerCase();
  const value = match[2].trim().replace(/^["']|["']$/g, '').trim();
  if (!value) return { scope: 'all', query: trimmed };
  return {
    scope: key === 'by' ? 'author' : key,
    query: value
  };
}

/** Scores a Dig search result against a query and scope. */
export function scoreSearchResult(item, query, scope = 'all') {
  const q = String(query ?? '').trim();
  if (!q) return { score: 1, exact: true };

  if (scope === 'isbn') {
    const wanted = cleanIsbn(q);
    if (!wanted) return { score: 0, exact: false };
    const itemIsbn = cleanIsbn(item.isbn);
    if (itemIsbn && (itemIsbn === wanted || itemIsbn.includes(wanted) || wanted.includes(itemIsbn))) {
      return { score: 200, exact: true };
    }
    // Check title/note in case a local filename carries the ISBN digits.
    const titleDigits = cleanIsbn(item.title);
    if (titleDigits && titleDigits.includes(wanted)) return { score: 140, exact: true };
    return { score: 0, exact: false };
  }

  if (scope === 'title') {
    return scoreQueryAgainstFields(q, [{ value: item.title, weight: 1.4 }]);
  }

  if (scope === 'author') {
    return scoreQueryAgainstFields(q, [{ value: item.author, weight: 1.3 }]);
  }

  // scope === 'all'
  const fields = [
    { value: item.title, weight: 1.35 },
    { value: item.author, weight: 1.2 },
    { value: item.year, weight: 0.7 },
    { value: item.isbn, weight: 1.2 },
    { value: cleanIsbn(item.isbn), weight: 1.2 }
  ];
  return scoreQueryAgainstFields(q, fields);
}

/**
 * Checks whether the returned results contain a close spelling correction for a
 * mistyped Dig query (for example, "frankenstien" -> "Frankenstein" or
 * "dostoyevsky" -> "Fyodor Dostoevsky").
 */
export function suggestDigCorrection(query, results, scope = 'all') {
  const q = String(query ?? '').trim();
  if (!q || q.length < 4 || scope === 'isbn' || /^\d+$/.test(q)) return null;

  const qPlain = plain(q);
  const qTokens = words(q);
  if (qTokens.length === 0 || qTokens.length > 6) return null;

  // If multiple results already match every token exactly, the query is spelled fine.
  let exactHits = 0;
  for (const item of results.slice(0, 12)) {
    const m = scoreSearchResult(item, q, scope);
    if (m.exact && m.score > 0) exactHits += 1;
  }
  if (exactHits >= 2) return null;

  let bestSuggestion = null;
  let bestScore = 0;

  const consider = (rawCandidate) => {
    const candidate = String(rawCandidate ?? '').trim();
    if (!candidate || candidate.length > 80) return;
    const cPlain = plain(candidate);
    if (!cPlain || cPlain === qPlain || cPlain.includes(qPlain)) return;

    const cWords = words(candidate);
    if (cWords.length === 0 || cWords.length > qTokens.length + 3) return;

    let fuzzyTokens = 0;
    let totalScore = 0;

    for (const qt of qTokens) {
      const m = matchTokenInField(qt, cPlain, cWords);
      if (m.score === 0) return;
      if (!m.exact) fuzzyTokens += 1;
      totalScore += m.score;
    }

    if (fuzzyTokens === 0) return;

    // Prefer candidates whose length is closest to the user's query (e.g. "Frankenstein" over "Frankenstein Illustrated Edition").
    const lengthPenalty = Math.abs(cWords.length - qTokens.length) * 6;
    const finalScore = totalScore / qTokens.length - lengthPenalty;
    if (finalScore > bestScore) {
      bestScore = finalScore;
      bestSuggestion = candidate;
    }
  };

  for (const item of results.slice(0, 20)) {
    if (scope === 'all' || scope === 'title') {
      consider(item.title);
      const shortTitle = String(item.title || '').split(/\s*[;:]\s+/)[0];
      if (shortTitle && shortTitle !== item.title) consider(shortTitle);
    }
    if (scope === 'all' || scope === 'author') {
      consider(item.author);
      for (const part of String(item.author || '').split(/\s*[,;&]\s*/)) {
        consider(part);
      }
    }
  }

  return bestSuggestion;
}
