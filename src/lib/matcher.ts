/**
 * Title matching engine.
 *
 * Finds note titles mentioned as plain text inside a markdown body, using
 * longest-first matching, Unicode-aware word boundaries and accent/case
 * insensitive comparison - the strategy proven by the Python V2 script,
 * hardened against its known weaknesses.
 * Pure functions only - no Obsidian or DOM imports.
 */

import { escapeRegExp, stripAccentsWithMap, type NormalizedText } from './text';
import { computeProtectedRanges } from './protected-ranges';
import type { LinkType } from '../types';

/** A confirmed title occurrence, positioned in the ORIGINAL text. */
export interface TitleMatch {
  /** Start offset in the original body (inclusive). */
  readonly start: number;
  /** End offset in the original body (exclusive). */
  readonly end: number;
  /** Canonical note title (correct case/accents) to link to. */
  readonly title: string;
  /** Exact text found in the document (original case/accents). */
  readonly matchedText: string;
}

/**
 * One matchable term: a spelling found in note text (`term` — a file name,
 * a frontmatter alias, or a frontmatter `title`) mapping to the canonical
 * note title to link to (`title`).
 */
export interface TitleTerm {
  /** Spelling searched for in the body (basename, alias, …). */
  readonly term: string;
  /** Canonical note title (correct name) the link must point to. */
  readonly title: string;
}

/** Options controlling {@link findTitleMatches}. */
export interface MatchOptions {
  /** Compare against accent-stripped titles/text. */
  readonly ignoreAccents: boolean;
  /**
   * Basename of the note currently being processed; enables
   * self-reference skipping when {@link skipSelfReferences} is set.
   */
  readonly selfTitle?: string | undefined;
  /** Never link a note's own title inside itself. */
  readonly skipSelfReferences: boolean;
  /**
   * Minimum normalized term length (characters) for unprepared term
   * lists. Prepared indexes already applied their own filter.
   */
  readonly minimumTitleLength?: number | undefined;
  /** Raw terms that must never be linked (normalized internally). */
  readonly ignoredTitles?: readonly string[] | undefined;
  /** Also protect ATX heading lines from being linked inside. */
  readonly skipHeadings?: boolean | undefined;
  /**
   * Link syntax the matches will be emitted in; forwarded to the index
   * filter for raw term lists (see {@link PrepareIndexOptions.linkType}).
   */
  readonly linkType?: LinkType | undefined;
}

/**
 * Normalized comparison key for a term, accent-insensitive when requested
 * so a note named "Café" does not link itself through a "cafe" mention
 * either, and an ignored "cafe" also covers the note titled "Café".
 */
export function termKey(term: string, ignoreAccents: boolean): string {
  const stripped = ignoreAccents ? stripAccentsWithMap(term).text : term;
  return stripped.toLowerCase();
}

/** Lowercase key alias kept for readability at self-reference call sites. */
function titleKey(title: string, ignoreAccents: boolean): string {
  return termKey(title, ignoreAccents);
}

/** One prepared term: compiled pattern plus its resolution keys. */
export interface PreparedTermPattern {
  /** Original term spelling (basename or alias as stored). */
  readonly term: string;
  /** Canonical note title to link to. */
  readonly title: string;
  /** Normalized comparison key of the term (see {@link termKey}). */
  readonly key: string;
  /** Normalized comparison key of the canonical title. */
  readonly titleKey: string;
  /** Length of the normalized term (longest-first ordering). */
  readonly normalizedLength: number;
  /**
   * True when the term contains spaceless-script characters (Han,
   * kana, Hangul, Thai, …): such terms match inside continuous text
   * and are boundary-checked per candidate instead of by lookaround.
   */
  readonly spaceless: boolean;
  /** Global, case-insensitive pattern with Unicode boundaries. */
  readonly pattern: RegExp;
}

/**
 * Scripts written without spaces between words. Hangul is deliberately
 * absent: Korean is spaced orthography, so ordinary word boundaries
 * apply and a title cannot match inside a longer Korean word.
 */
const SPACELESS_SCRIPT_CHAR =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;
/** Unicode replacement for `\b` character class (single char test). */
const WORD_CHAR = /[\p{L}\p{N}_]/u;

/**
 * Boundary rule for spaceless-script terms: a neighbouring character
 * invalidates the match only when it is a word character of a SPACED
 * script glued directly to the term. Neighbouring spaceless-script
 * characters are the normal continuous-text case and never invalidate -
 * without this, a CJK title could essentially never match, since every
 * following CJK character is a letter.
 */
function spacelessBoundaryOk(
  layerText: string,
  normStart: number,
  normEnd: number
): boolean {
  const invalidates = (char: string): boolean =>
    char !== '' && WORD_CHAR.test(char) && !SPACELESS_SCRIPT_CHAR.test(char);
  // Last code point before the match (stepping over a surrogate pair).
  let before = '';
  if (normStart > 0) {
    let index = normStart - 1;
    const unit = layerText.charCodeAt(index);
    if (unit >= 0xdc00 && unit <= 0xdfff && index > 0) {
      index -= 1;
    }
    const codePoint = layerText.codePointAt(index);
    before = codePoint === undefined ? '' : String.fromCodePoint(codePoint);
  }
  let after = '';
  if (normEnd < layerText.length) {
    const codePoint = layerText.codePointAt(normEnd);
    after = codePoint === undefined ? '' : String.fromCodePoint(codePoint);
  }
  return !invalidates(before) && !invalidates(after);
}

/** Precompiled title index, built once and reused for every note of a run. */
export interface PreparedTitleIndex {
  /** Patterns sorted longest-term first (deterministic tie-break by key). */
  readonly patterns: readonly PreparedTermPattern[];
  /**
   * Spellings claimed by more than one distinct canonical title. The
   * first claimant (titles before aliases, then path order) wins the
   * link; this list exists so previews can report the ambiguity instead
   * of resolving it silently.
   */
  readonly ambiguousTerms: readonly string[];
}

/** Options for {@link prepareTitleIndex}. */
export interface PrepareIndexOptions {
  /** Compare against accent-stripped terms/text. */
  readonly ignoreAccents: boolean;
  /** Drop terms whose normalized length is below this (default 1). */
  readonly minimumTitleLength?: number | undefined;
  /** Raw terms that must never be linked. */
  readonly ignoredTitles?: readonly string[] | undefined;
  /**
   * Link syntax the index will emit. Drives the structural-character
   * filter on canonical titles (security audit S-01): wikilink syntaxes
   * cannot represent `[ ] | # ^` in a target, so such titles are dropped;
   * markdown targets are percent-encoded and only newline titles drop.
   * Defaults to the strict wikilink behavior.
   */
  readonly linkType?: LinkType | undefined;
}

/**
 * Builds the normalized search layer: either an accent-stripped copy of the
 * body with its index map, or an identity view when accents matter.
 */
function buildSearchLayer(
  body: string,
  ignoreAccents: boolean
): NormalizedText & { toOriginalEndExclusive(index: number): number } {
  if (!ignoreAccents) {
    return {
      text: body,
      map: [],
      toOriginalEndExclusive: (index: number): number => index,
    };
  }
  const normalized = stripAccentsWithMap(body);
  return {
    ...normalized,
    toOriginalEndExclusive: (index: number): number =>
      index >= normalized.text.length
        ? body.length
        : (normalized.map[index] ?? body.length),
  };
}

/** Unicode-safe replacement for `\b`: letters, digits and underscore count. */
const WORD_CHARS_ONLY = '[\\p{L}\\p{N}_]';

/**
 * Compiles a term list into a reusable index: normalizes every term,
 * drops empties, sub-minimum-length terms and ignored terms, resolves
 * key collisions first-claimant-wins (callers order terms titles-first,
 * then by path), records genuinely ambiguous spellings, and precompiles
 * one global pattern per surviving term. Building this once per command
 * run - instead of recompiling every regex for every note - is what
 * keeps vault-wide runs linear in notes instead of quadratic.
 */
export function prepareTitleIndex(
  terms: readonly TitleTerm[],
  options: PrepareIndexOptions
): PreparedTitleIndex {
  const minimum = options.minimumTitleLength ?? 1;
  const ignoredKeys = new Set(
    (options.ignoredTitles ?? []).map((title) =>
      termKey(title, options.ignoreAccents)
    )
  );
  const claimedTitleByKey = new Map<string, string>();
  const ambiguous: string[] = [];
  const ambiguousKeys = new Set<string>();
  const patterns: PreparedTermPattern[] = [];

  for (const { term, title } of terms) {
    const normalized = options.ignoreAccents
      ? stripAccentsWithMap(term).text
      : term;
    // A term that normalizes to nothing cannot be matched safely.
    if (normalized.trim() === '') {
      continue;
    }
    // Structural safety (security audit S-01): vault-controlled strings are
    // re-emitted as link syntax. A term carrying a newline or wikilink
    // delimiters would break out of the emitted link, so it is never
    // indexed; likewise a canonical title with a newline. In wikilink
    // modes a title containing `[ ] | # ^` cannot be represented safely
    // at all (no escaping exists outside tables) and is dropped; markdown
    // targets are percent-encoded, so those titles stay linkable there.
    if (
      /[\n\r]/u.test(term) ||
      term.includes('[[') ||
      term.includes(']]') ||
      /[\n\r]/u.test(title) ||
      (options.linkType !== 'markdown' && /[\[\]|#^]/u.test(title))
    ) {
      continue;
    }
    const key = normalized.toLowerCase();
    // Minimum length counts code points of the ORIGINAL term (NFC, so
    // composed/decomposed spellings agree): folding ß→ss must not let a
    // one-character title pass a minimum of 2.
    const termCodePoints = Array.from(term.normalize('NFC')).length;
    if (termCodePoints < minimum || ignoredKeys.has(key)) {
      continue;
    }
    const claimedTitle = claimedTitleByKey.get(key);
    if (claimedTitle !== undefined) {
      if (claimedTitle !== title && !ambiguousKeys.has(key)) {
        ambiguousKeys.add(key);
        ambiguous.push(term);
      }
      continue;
    }
    claimedTitleByKey.set(key, title);
    const spaceless = SPACELESS_SCRIPT_CHAR.test(normalized);
    patterns.push({
      term,
      title,
      key,
      titleKey: titleKey(title, options.ignoreAccents),
      normalizedLength: normalized.length,
      spaceless,
      pattern: new RegExp(
        spaceless
          ? escapeRegExp(normalized)
          : `(?<!${WORD_CHARS_ONLY})${escapeRegExp(normalized)}(?!${WORD_CHARS_ONLY})`,
        'gui'
      ),
    });
  }

  // Longest terms first so "Machine Learning" beats "Learning" during
  // candidate generation (the overlap pass re-sorts by position anyway).
  patterns.sort((a, b) => {
    const byLength = b.normalizedLength - a.normalizedLength;
    return byLength !== 0 ? byLength : a.key.localeCompare(b.key);
  });

  return { patterns, ambiguousTerms: ambiguous };
}

/**
 * Finds all valid, non-overlapping title occurrences in `body`.
 *
 * Pipeline:
 * 1. normalize (optional accent stripping, keeping the index map),
 * 2. match every prepared term longest-first with Unicode boundaries,
 * 3. drop matches touching protected regions (code, links, math, comments),
 * 4. greedily keep non-overlapping matches (longest wins on ties).
 *
 * `terms` may be a raw term list (prepared on the spot, convenient for
 * single notes and tests) or a {@link PreparedTitleIndex} compiled once
 * for a whole vault run.
 */
export function findTitleMatches(
  body: string,
  terms: PreparedTitleIndex | readonly TitleTerm[],
  options: MatchOptions
): TitleMatch[] {
  const isTermList = (
    value: PreparedTitleIndex | readonly TitleTerm[]
  ): value is readonly TitleTerm[] => Array.isArray(value);
  const prepared: PreparedTitleIndex = isTermList(terms)
    ? prepareTitleIndex(terms, {
        ignoreAccents: options.ignoreAccents,
        minimumTitleLength: options.minimumTitleLength,
        ignoredTitles: options.ignoredTitles,
        linkType: options.linkType,
      })
    : terms;
  if (prepared.patterns.length === 0 || body === '') {
    return [];
  }

  const layer = buildSearchLayer(body, options.ignoreAccents);

  const selfKey =
    options.skipSelfReferences && options.selfTitle !== undefined
      ? titleKey(options.selfTitle, options.ignoreAccents)
      : undefined;

  const candidates: TitleMatch[] = [];

  for (const preparedPattern of prepared.patterns) {
    // Skip the note's own title AND its aliases: both keys are its terms.
    if (
      selfKey !== undefined &&
      (preparedPattern.titleKey === selfKey || preparedPattern.key === selfKey)
    ) {
      continue;
    }

    for (const match of layer.text.matchAll(preparedPattern.pattern)) {
      const normStart = match.index;
      const normEnd = normStart + match[0].length;
      if (
        preparedPattern.spaceless &&
        !spacelessBoundaryOk(layer.text, normStart, normEnd)
      ) {
        continue;
      }

      // Map back through the index map; identity when accents matter.
      const start = options.ignoreAccents
        ? (layer.map[normStart] ?? normStart)
        : normStart;
      const end = layer.toOriginalEndExclusive(normEnd);

      candidates.push({
        start,
        end,
        title: preparedPattern.title,
        matchedText: body.slice(start, end),
      });
    }
  }

  if (candidates.length === 0) {
    return [];
  }

  // Structural protection: compute once over the original body, merge the
  // (possibly overlapping) ranges sorted, then sweep candidates in start
  // order with a moving pointer - O(C log C + R log R) instead of the
  // O(C x R) filter (security audit S-02: dense mention + code-span notes
  // made the product term dominate vault scans).
  const protectedRanges = computeProtectedRanges(body, {
    skipHeadings: options.skipHeadings,
  });
  protectedRanges.sort((a, b) => a.start - b.start || a.end - b.end);
  const mergedRanges: Array<{ start: number; end: number }> = [];
  for (const range of protectedRanges) {
    const last = mergedRanges[mergedRanges.length - 1];
    if (last !== undefined && range.start <= last.end) {
      if (range.end > last.end) {
        mergedRanges[mergedRanges.length - 1] = {
          start: last.start,
          end: range.end,
        };
      }
    } else {
      mergedRanges.push({ start: range.start, end: range.end });
    }
  }
  candidates.sort((a, b) => a.start - b.start || a.end - b.end);
  const usable: TitleMatch[] = [];
  let rangeIndex = 0;
  for (const candidate of candidates) {
    while (
      rangeIndex < mergedRanges.length &&
      (mergedRanges[rangeIndex]?.end ?? 0) <= candidate.start
    ) {
      rangeIndex += 1;
    }
    const range = mergedRanges[rangeIndex];
    const intersects = range !== undefined && range.start < candidate.end;
    if (!intersects) {
      usable.push(candidate);
    }
  }

  // Overlap resolution: earliest start wins, longer match breaks ties.
  usable.sort((a, b) => {
    const byStart = a.start - b.start;
    if (byStart !== 0) {
      return byStart;
    }
    return b.end - b.start - (a.end - a.start);
  });

  const selected: TitleMatch[] = [];
  let lastEnd = -1;
  for (const candidate of usable) {
    if (candidate.start < lastEnd) {
      continue;
    }
    selected.push(candidate);
    lastEnd = candidate.end;
  }
  return selected;
}
