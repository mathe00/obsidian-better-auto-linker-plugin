/**
 * Title matching engine.
 *
 * Finds note titles mentioned as plain text inside a markdown body, using
 * longest-first matching, Unicode-aware word boundaries and accent/case
 * insensitive comparison - the strategy proven by the Python V2 script,
 * hardened against its known weaknesses.
 * Pure functions only - no Obsidian or DOM imports.
 */

import { stripAccentsWithMap, type NormalizedText } from './text';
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
  /**
   * Heading the link points into, when this match came from a section
   * term (`[[Note#Heading]]` targets, roadmap H2).
   */
  readonly section?: string | undefined;
  /**
   * Vault path of the entry that authored this term (section/learned
   * terms only). When set, resolution must target this copy, never a
   * same-basename sibling (judge R1 F2/D6).
   */
  readonly ownerPath?: string | undefined;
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
  /**
   * When set, this is a section term: `term` is a heading text and
   * matches link to `[[title#section]]` instead of the whole note.
   */
  readonly section?: string | undefined;
  /**
   * Vault path of the entry that authored this term. Set for section
   * and learned terms so duplicate-basename copies stay distinct
   * (see {@link TitleMatch.ownerPath}).
   */
  readonly ownerPath?: string | undefined;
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

/**
 * Selection key for one preview row: canonical title + matched surface,
 * both normalized (UX-08: frontmatter/learned aliases of the same note
 * are distinct surfaces and must be selectable independently, instead
 * of collapsing into one title-keyed row). Shared by the preview modal
 * (which builds keys) and the pipeline (which honours them).
 */
export function surfaceKey(
  title: string,
  surface: string,
  ignoreAccents: boolean
): string {
  return `${termKey(title, ignoreAccents)}\u0000${termKey(surface, ignoreAccents)}`;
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
  /**
   * Case-folded normalized term (see `foldCodePoint`): the literal the
   * Aho-Corasick automaton built by {@link prepareTitleIndex} searches
   * for. Its UTF-16 length always equals `normalizedLength` (folding is
   * length-preserving by construction), so automaton offsets translate
   * directly to search-layer offsets.
   */
  readonly foldedTerm: string;
  /** Heading target for section terms (see {@link TitleTerm.section}). */
  readonly section?: string | undefined;
  /** Authoring entry path for section/learned terms. */
  readonly ownerPath?: string | undefined;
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
 * Folds ONE code point to its Unicode simple-case-folding representative
 * (what the regex `i` flag compares by), as a single code point of the
 * same UTF-16 length. `toLowerCase` agrees except for: ſ (folds to s,
 * lowercase keeps ſ), ς (final sigma, folds to σ), µ U+00B5 (folds to
 * Greek μ), and İ U+0130 (no simple fold - kept as-is; its full fold is
 * two code points and the regex never matches it against plain `i`).
 * Context-sensitivity (final sigma after Σ) does not arise because
 * folding is per code point, never per string.
 */
function foldCodePoint(codePoint: string): string {
  if (codePoint === 'ſ') {
    return 's';
  }
  if (codePoint === 'ς') {
    return 'σ';
  }
  if (codePoint === 'µ') {
    return 'μ';
  }
  if (codePoint === 'İ') {
    return 'İ';
  }
  const lowered = codePoint.toLowerCase();
  return lowered.length === codePoint.length ? lowered : codePoint;
}

/** Folds a whole search layer code point by code point (length-preserving). */
function foldLayerText(text: string): string {
  let folded = '';
  for (const codePoint of text) {
    folded += foldCodePoint(codePoint);
  }
  return folded;
}

/** Last code point before `index` (stepping over a surrogate pair), or ''. */
function codePointBefore(text: string, index: number): string {
  if (index <= 0) {
    return '';
  }
  let at = index - 1;
  const unit = text.charCodeAt(at);
  if (unit >= 0xdc00 && unit <= 0xdfff && at > 0) {
    at -= 1;
  }
  const codePoint = text.codePointAt(at);
  return codePoint === undefined ? '' : String.fromCodePoint(codePoint);
}

/** Code point starting at `index`, or '' when out of range. */
function codePointAfter(text: string, index: number): string {
  if (index >= text.length) {
    return '';
  }
  const codePoint = text.codePointAt(index);
  return codePoint === undefined ? '' : String.fromCodePoint(codePoint);
}

/**
 * Boundary rule for spaced-script terms - the manual equivalent of the
 * lookarounds `(?<![\p{L}\p{N}_])` / `(?![\p{L}\p{N}_])`: a neighbouring
 * word code point (either side) invalidates the match.
 */
function boundaryOk(
  layerText: string,
  normStart: number,
  normEnd: number
): boolean {
  const isWord = (char: string): boolean => char !== '' && WORD_CHAR.test(char);
  return (
    !isWord(codePointBefore(layerText, normStart)) &&
    !isWord(codePointAfter(layerText, normEnd))
  );
}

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
  return (
    !invalidates(codePointBefore(layerText, normStart)) &&
    !invalidates(codePointAfter(layerText, normEnd))
  );
}

/**
 * Aho-Corasick automaton over the folded terms (perf audit PERF-1):
 * one linear pass over the folded layer finds every term occurrence,
 * replacing a full regex scan per term per note (O(terms x text)).
 * Transitions/failures/outputs are parallel arrays indexed by node;
 * outputs hold indexes into the owning index's `patterns` array
 * (including patterns reachable via failure links).
 */
export interface TitleAutomaton {
  readonly transitions: ReadonlyArray<ReadonlyMap<string, number>>;
  readonly failures: readonly number[];
  readonly outputs: ReadonlyArray<readonly number[]>;
}

/** Builds the automaton for `patterns` (already in final sorted order). */
function buildAutomaton(
  patterns: readonly PreparedTermPattern[]
): TitleAutomaton {
  const transitions: Array<Map<string, number>> = [new Map<string, number>()];
  const failures: number[] = [0];
  const outputs: number[][] = [[]];
  const newNode = (): number => {
    transitions.push(new Map<string, number>());
    failures.push(0);
    outputs.push([]);
    return transitions.length - 1;
  };
  patterns.forEach((pattern, patternIndex) => {
    let node = 0;
    for (let i = 0; i < pattern.foldedTerm.length; i += 1) {
      const char = pattern.foldedTerm.charAt(i);
      let next = transitions[node]?.get(char);
      if (next === undefined) {
        next = newNode();
        transitions[node]?.set(char, next);
      }
      node = next;
    }
    outputs[node]?.push(patternIndex);
  });
  // Breadth-first failure links; outputs inherit the failure node's.
  const queue: number[] = [];
  for (const child of transitions[0]?.values() ?? []) {
    failures[child] = 0;
    queue.push(child);
  }
  for (const node of queue) {
    for (const [char, child] of transitions[node] ?? []) {
      let fallback = failures[node] ?? 0;
      while (fallback !== 0 && !(transitions[fallback]?.has(char) ?? false)) {
        fallback = failures[fallback] ?? 0;
      }
      failures[child] = transitions[fallback]?.get(char) ?? 0;
      const inherited = outputs[failures[child] ?? 0] ?? [];
      for (const patternIndex of inherited) {
        outputs[child]?.push(patternIndex);
      }
      queue.push(child);
    }
  }
  return { transitions, failures, outputs };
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
  /**
   * Distinct section names present in more than one note: never
   * indexed (unique-only gate, roadmap H2), so a plain mention of
   * e.g. "Introduction" cannot silently link into a guessed note.
   * Previews report this count.
   */
  readonly ambiguousSectionCount: number;
  /** Aho-Corasick automaton over `patterns`' folded terms (PERF-1). */
  readonly automaton: TitleAutomaton;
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
      foldLayerText(termKey(title, options.ignoreAccents))
    )
  );
  const claimedByKey = new Map<
    string,
    {
      readonly title: string;
      readonly ownerPath: string | undefined;
      readonly pattern: PreparedTermPattern;
    }
  >();
  const ambiguous: string[] = [];
  const ambiguousKeys = new Set<string>();
  const patterns: PreparedTermPattern[] = [];

  // Shared admission filter for the uniqueness pre-pass and the main
  // loop below: returns the normalized layer + key, or undefined when
  // the term is dropped for any structural/length/ignore reason.
  const classify = (
    term: string,
    title: string,
    section: string | undefined
  ): { readonly normalized: string; readonly key: string } | undefined => {
    const normalized = options.ignoreAccents
      ? stripAccentsWithMap(term).text
      : term;
    // A term that normalizes to nothing cannot be matched safely.
    if (normalized.trim() === '') {
      return undefined;
    }
    // Structural safety (security audit S-01): vault-controlled strings are
    // re-emitted as link syntax. A term carrying a newline or wikilink
    // delimiters would break out of the emitted link, so it is never
    // indexed; likewise a canonical title with a newline. In wikilink
    // modes a title containing `[ ] | # ^` cannot be represented safely
    // at all (no escaping exists outside tables) and is dropped; markdown
    // targets are percent-encoded, so those titles stay linkable there.
    // Section terms additionally require a representable heading:
    // a heading carrying `[ ] | # ^` or a newline can never be emitted
    // as a `#heading` target (SOTA pitfall, roadmap H2).
    if (
      /[\n\r]/u.test(term) ||
      term.includes('[[') ||
      term.includes(']]') ||
      /[\n\r]/u.test(title) ||
      (options.linkType !== 'markdown' && /[[\]|#^]/u.test(title)) ||
      (section !== undefined &&
        (/[[\]|#^\n\r]/u.test(section) || section.trim() === ''))
    ) {
      return undefined;
    }
    // Admission key uses the same simple-case folding the automaton
    // searches with (judge R1 D8): ſetup and setup are ONE key here,
    // so fold-colliding spellings hit first-claimant + ambiguity
    // reporting instead of both being admitted under distinct
    // toLowerCase keys and silently resolving by sort order.
    const key = foldLayerText(normalized);
    // Minimum length counts code points of the ORIGINAL term (NFC, so
    // composed/decomposed spellings agree): folding ß→ss must not let a
    // one-character title pass a minimum of 2.
    const termCodePoints = Array.from(term.normalize('NFC')).length;
    if (termCodePoints < minimum || ignoredKeys.has(key)) {
      return undefined;
    }
    return { normalized, key };
  };

  // Section uniqueness pre-pass (roadmap H2, gate decision): a heading
  // text present in more than one enrolled NOTE is never indexed at
  // all - silently linking "Introduction" into a guessed note repeats
  // the wrong-target defect class this codebase already fixed for
  // duplicate basenames. Identity is the owning note's PATH when the
  // term carries one (security re-audit R2-01: two duplicate-basename
  // copies sharing a heading are two notes, not one unique title);
  // repeats inside one note stay unique.
  const sectionOwnersByKey = new Map<string, Set<string>>();
  for (const { term, title, section, ownerPath } of terms) {
    if (section === undefined) {
      continue;
    }
    const classified = classify(term, title, section);
    if (classified === undefined) {
      continue;
    }
    const owners = sectionOwnersByKey.get(classified.key) ?? new Set<string>();
    owners.add(ownerPath ?? title);
    sectionOwnersByKey.set(classified.key, owners);
  }
  const ambiguousSectionKeys = new Set<string>();
  for (const [key, owners] of sectionOwnersByKey) {
    if (owners.size > 1) {
      ambiguousSectionKeys.add(key);
    }
  }

  for (const { term, title, section, ownerPath } of terms) {
    const classified = classify(term, title, section);
    if (classified === undefined) {
      continue;
    }
    const { normalized, key } = classified;
    if (section !== undefined && ambiguousSectionKeys.has(key)) {
      continue;
    }
    const claimed = claimedByKey.get(key);
    if (claimed !== undefined) {
      // Owner conflict (security re-audit R2-01): the same surface
      // authored by two different copies (learned alias taught by
      // both A/Index and B/Index links, or learned-vs-section across
      // copies) is ambiguous even though the title matches - drop
      // the earlier pattern too, so neither copy silently wins.
      // Fold-equal titles count as the same basename here (judge R2
      // R2A-02): copies whose names differ only by case (Index vs
      // index) are still duplicate-basename copies to the owner
      // identity invariant, even though exact title strings differ.
      const ownerConflict =
        claimed.pattern.titleKey ===
          foldLayerText(termKey(title, options.ignoreAccents)) &&
        claimed.ownerPath !== undefined &&
        ownerPath !== undefined &&
        claimed.ownerPath !== ownerPath;
      if (
        (claimed.title !== title || ownerConflict) &&
        !ambiguousKeys.has(key)
      ) {
        ambiguousKeys.add(key);
        ambiguous.push(term);
        if (ownerConflict) {
          const at = patterns.indexOf(claimed.pattern);
          if (at !== -1) {
            patterns.splice(at, 1);
          }
        }
      }
      continue;
    }
    const spaceless = SPACELESS_SCRIPT_CHAR.test(normalized);
    const pattern: PreparedTermPattern = {
      term,
      title,
      key,
      titleKey: foldLayerText(termKey(title, options.ignoreAccents)),
      normalizedLength: normalized.length,
      spaceless,
      foldedTerm: foldLayerText(normalized),
      ...(section === undefined ? {} : { section }),
      ...(ownerPath === undefined ? {} : { ownerPath }),
    };
    claimedByKey.set(key, { title, ownerPath, pattern });
    patterns.push(pattern);
  }

  // Longest terms first so "Machine Learning" beats "Learning" during
  // candidate generation (the overlap pass re-sorts by position anyway).
  patterns.sort((a, b) => {
    const byLength = b.normalizedLength - a.normalizedLength;
    return byLength !== 0 ? byLength : a.key.localeCompare(b.key);
  });

  return {
    patterns,
    ambiguousTerms: ambiguous,
    ambiguousSectionCount: ambiguousSectionKeys.size,
    automaton: buildAutomaton(patterns),
  };
}

/**
 * Finds all valid, non-overlapping title occurrences in `body`.
 *
 * Pipeline:
 * 1. normalize (optional accent stripping, keeping the index map),
 * 2. scan the folded layer once with the Aho-Corasick automaton,
 *    applying Unicode boundary rules per occurrence,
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
      ? foldLayerText(termKey(options.selfTitle, options.ignoreAccents))
      : undefined;

  const candidates: TitleMatch[] = [];

  // One Aho-Corasick pass over the folded layer replaces a regex scan
  // per term (PERF-1). Occurrences are emitted exactly as the old
  // per-pattern global regexes emitted them: per-pattern greedy
  // consumption (an accepted occurrence blocks overlapping starts of
  // the SAME pattern until its end). Spaceless patterns consume on
  // occurrence and are boundary-filtered afterwards (old order);
  // spaced patterns fold the boundary into acceptance, so a boundary
  // failure consumes nothing (old lookaround order).
  const foldedLayer = foldLayerText(layer.text);
  const { transitions, failures, outputs } = prepared.automaton;
  const nextAllowedStart = new Array<number>(prepared.patterns.length).fill(0);
  let state = 0;
  for (let index = 0; index < foldedLayer.length; index += 1) {
    const char = foldedLayer.charAt(index);
    while (state !== 0 && !(transitions[state]?.has(char) ?? false)) {
      state = failures[state] ?? 0;
    }
    state = transitions[state]?.get(char) ?? 0;
    for (const patternIndex of outputs[state] ?? []) {
      const preparedPattern = prepared.patterns[patternIndex];
      if (preparedPattern === undefined) {
        continue;
      }
      // Skip the note's own title AND its aliases: both keys are its terms.
      if (
        selfKey !== undefined &&
        (preparedPattern.titleKey === selfKey ||
          preparedPattern.key === selfKey)
      ) {
        continue;
      }
      const normEnd = index + 1;
      const normStart = normEnd - preparedPattern.foldedTerm.length;
      if (normStart < (nextAllowedStart[patternIndex] ?? 0)) {
        continue;
      }
      if (preparedPattern.spaceless) {
        nextAllowedStart[patternIndex] = normEnd;
        if (!spacelessBoundaryOk(layer.text, normStart, normEnd)) {
          continue;
        }
      } else {
        if (!boundaryOk(layer.text, normStart, normEnd)) {
          continue;
        }
        nextAllowedStart[patternIndex] = normEnd;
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
        ...(preparedPattern.section === undefined
          ? {}
          : { section: preparedPattern.section }),
        ...(preparedPattern.ownerPath === undefined
          ? {}
          : { ownerPath: preparedPattern.ownerPath }),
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
  protectedRanges.sort((a, b) =>
    a.start !== b.start ? a.start - b.start : a.end - b.end
  );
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
  candidates.sort((a, b) =>
    a.start !== b.start ? a.start - b.start : a.end - b.end
  );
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
