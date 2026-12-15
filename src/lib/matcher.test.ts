/** Unit tests for the title matching engine. */

import { describe, expect, it } from 'vitest';
import {
  findTitleMatches,
  prepareTitleIndex,
  type TitleMatch,
} from './matcher';
import { escapeRegExp, stripAccentsWithMap } from './text';
import { computeProtectedRanges } from './protected-ranges';

const SETTINGS_BASE = { ignoreAccents: true, skipSelfReferences: true };

function match(
  body: string,
  titles: readonly string[],
  overrides: Partial<Parameters<typeof findTitleMatches>[2]> = {}
) {
  return findTitleMatches(
    body,
    titles.map((title) => ({ term: title, title })),
    {
      ...SETTINGS_BASE,
      ...overrides,
    }
  );
}

describe('findTitleMatches', () => {
  it('matches multi-word titles mid-sentence with different casing', () => {
    const matches = match('we discussed machine learning today', [
      'Machine Learning',
    ]);
    expect(matches).toHaveLength(1);
    expect(matches[0]?.matchedText).toBe('machine learning');
    expect(matches[0]?.title).toBe('Machine Learning');
  });

  it('longest title wins when titles overlap', () => {
    const matches = match('study Machine Learning now', [
      'Learning',
      'Machine Learning',
    ]);
    expect(matches).toHaveLength(1);
    expect(matches[0]?.title).toBe('Machine Learning');
  });

  it('longest title wins the same-start tie-break', () => {
    // Both titles match at the SAME offset with different lengths: the
    // overlap pass must keep the longer one (matcher.ts tie-break).
    const body = 'study Machine Learning now';
    const matches = match(body, ['Machine', 'Machine Learning']);
    expect(matches).toHaveLength(1);
    expect(matches[0]?.title).toBe('Machine Learning');
    expect(matches[0]?.matchedText).toBe('Machine Learning');
    expect(body.slice(matches[0]?.start, matches[0]?.end)).toBe(
      'Machine Learning'
    );
  });

  it('is accent-insensitive when enabled (composed source)', () => {
    const matches = match('je vais au cafe ce soir', ['Café']);
    expect(matches).toHaveLength(1);
    expect(matches[0]?.matchedText).toBe('cafe');
  });

  it('survives NFD-decomposed source text without index shift', () => {
    // "café" stored as c-a-f-e-combining-accent (what some editors emit).
    const nfd = 'au cafe\u0301 maintenant';
    const matches = match(nfd, ['Café']);
    expect(matches).toHaveLength(1);
    expect(matches[0]?.matchedText).toBe('cafe\u0301');
  });

  it('respects accents when ignoreAccents is false', () => {
    const matches = match('meet at the cafe', ['Café'], {
      ignoreAccents: false,
    });
    expect(matches).toHaveLength(0);
  });

  it('filters dense candidates against dense protected ranges (S-02)', () => {
    // 4000 prose mentions interleaved with 4000 code spans: the old
    // O(candidates x ranges) filter slowed linearly worse than linearly;
    // the sort+merge sweep keeps this at milliseconds. The correctness
    // assertion (exactly the prose mentions) is the real test.
    const body = 'Café `code` '.repeat(4000);
    const started = performance.now();
    const matches = match(body, ['Café']);
    expect(matches).toHaveLength(4000);
    expect(performance.now() - started).toBeLessThan(2000);
  });

  it('matches with exact accents when ignoreAccents is false', () => {
    // Positive accent-sensitive match: exercises the identity search layer
    // (toOriginalEndExclusive) that the negative case above never reaches.
    const body = 'meet at the Café now';
    const matches = match(body, ['Café'], { ignoreAccents: false });
    expect(matches).toHaveLength(1);
    expect(matches[0]?.matchedText).toBe('Café');
    expect(body.slice(matches[0]?.start, matches[0]?.end)).toBe('Café');
  });

  it('never links inside a longer word', () => {
    const matches = match('the catopia project', ['Cat']);
    expect(matches).toHaveLength(0);
  });

  it('links up to adjacent punctuation but keeps it outside', () => {
    const matches = match('read Project X.', ['Project X']);
    expect(matches).toHaveLength(1);
    expect(matches[0]?.matchedText).toBe('Project X');
    expect(matches[0]?.end).toBe('read Project X.'.length - 1);
  });

  it('skips self-references when asked', () => {
    const matches = match('my own name is Café', ['Café'], {
      selfTitle: 'CAFÉ',
    });
    expect(matches).toHaveLength(0);
  });

  it('keeps self-references when skipping is disabled', () => {
    const matches = match('my own name is Cafe', ['Café'], {
      selfTitle: 'Café',
      skipSelfReferences: false,
    });
    expect(matches).toHaveLength(1);
  });

  it('ignores empty titles safely', () => {
    expect(match('nothing here', [''])).toHaveLength(0);
  });

  it('returns nothing on empty bodies or empty indexes', () => {
    expect(
      findTitleMatches('', [{ term: 'X', title: 'X' }], SETTINGS_BASE)
    ).toEqual([]);
    expect(findTitleMatches('x', [], SETTINGS_BASE)).toEqual([]);
  });

  it('resolves overlaps longest-first but keeps later standalone mentions', () => {
    // Overlapping occurrences: only the longest title survives...
    const overlapped = match('pure Machine Learning topic', [
      'Learning',
      'Machine Learning',
    ]);
    expect(overlapped.map((m) => m.title)).toEqual(['Machine Learning']);
    // ...while a second, non-overlapping mention stays linkable.
    const both = match('Machine Learning beats Learning alone', [
      'Learning',
      'Machine Learning',
    ]);
    expect(both.map((m) => m.title)).toEqual(['Machine Learning', 'Learning']);
  });

  it('matches an alias term and reports the canonical title', () => {
    const matches = findTitleMatches(
      'the coffeehouse scene',
      [{ term: 'Coffeehouse', title: 'Café' }],
      SETTINGS_BASE
    );
    expect(matches).toHaveLength(1);
    expect(matches[0]?.title).toBe('Café');
    expect(matches[0]?.matchedText).toBe('coffeehouse');
  });

  it('drops terms shorter than minimumTitleLength', () => {
    const matches = match('the AI topic', ['AI', 'AI Topic'], {
      minimumTitleLength: 3,
    });
    expect(matches.map((m) => m.title)).toEqual(['AI Topic']);
  });

  it('never matches ignored titles (accent-insensitively when enabled)', () => {
    const matches = match('meet at the Café', ['Café'], {
      ignoredTitles: ['cafe'],
    });
    expect(matches).toHaveLength(0);
  });

  it('skips aliases of the note itself when skipping self-references', () => {
    const matches = findTitleMatches(
      'my coffeehouse is called Café',
      [
        { term: 'Café', title: 'Café' },
        { term: 'Coffeehouse', title: 'Café' },
      ],
      { ...SETTINGS_BASE, selfTitle: 'Café' }
    );
    expect(matches).toHaveLength(0);
  });

  it('matches ß-folded text through the search layer', () => {
    const matches = match('the Strasse scene', ['Straße']);
    expect(matches).toHaveLength(1);
    expect(matches[0]?.matchedText).toBe('Strasse');
  });

  it('matches curly apostrophes and NBSP through the search layer', () => {
    const apostrophe = match('l’amour fou', ["L'amour"]);
    expect(apostrophe).toHaveLength(1);
    const nbsp = match('machine\u00A0learning today', ['Machine Learning']);
    expect(nbsp).toHaveLength(1);
    expect(nbsp[0]?.matchedText).toBe('machine\u00A0learning');
  });
});

describe('prepareTitleIndex', () => {
  it('reports ambiguous terms and keeps the first claimant', () => {
    const prepared = prepareTitleIndex(
      [
        { term: 'Project', title: 'Project' },
        { term: 'Project', title: 'Other Project' },
      ],
      { ignoreAccents: true }
    );
    expect(prepared.patterns).toHaveLength(1);
    expect(prepared.patterns[0]?.title).toBe('Project');
    expect(prepared.ambiguousTerms).toEqual(['Project']);
  });

  it('does not flag same-title duplicate terms as ambiguous', () => {
    const prepared = prepareTitleIndex(
      [
        { term: 'Café', title: 'Café' },
        { term: 'cafe', title: 'Café' },
      ],
      { ignoreAccents: true }
    );
    expect(prepared.patterns).toHaveLength(1);
    expect(prepared.ambiguousTerms).toEqual([]);
  });

  it('matches spaceless-script titles inside continuous CJK text', () => {
    const matches = match('机器学习很重要', ['机器学习']);
    expect(matches).toHaveLength(1);
    expect(matches[0]?.matchedText).toBe('机器学习');
    const subphrase = match('我爱机器学习和深度学习', ['机器学习', '深度学习']);
    expect(subphrase.map((m) => m.title)).toEqual(['机器学习', '深度学习']);
  });

  it('treats Hangul as spaced script (Korean word boundaries)', () => {
    const spaced = match('학습 안내 텍스트', ['학습']);
    expect(spaced).toHaveLength(1);
    const insideWord = match('재학습법 안내', ['학습']);
    expect(insideWord).toHaveLength(0);
  });

  it('blocks spaceless titles glued to spaced-script letters', () => {
    expect(match('x机器学习', ['机器学习'])).toHaveLength(0);
    expect(match('机器学习abc', ['机器学习'])).toHaveLength(0);
  });

  it('gate prefilter preserves Unicode folding matches (PERF-1)', () => {
    // ſ (U+017F) folds to s under Unicode simple case folding, so the
    // regex matches "Stop". The token is gate-exotic, so the prefilter
    // never skips it; the reverse direction (plain token, ſ in text)
    // is covered by the layer-side fold correction.
    const matches = match('Stop here now', ['ſtop']);
    expect(matches).toHaveLength(1);
    expect(matches[0]?.matchedText).toBe('Stop');
    const reversed = match('ſtop here now', ['stop']);
    expect(reversed).toHaveLength(1);
    expect(reversed[0]?.matchedText).toBe('ſtop');
    // Greek μ (U+03BC) and micro sign µ (U+00B5) fold together.
    const micro = match('the µ network', ['μ']);
    expect(micro).toHaveLength(1);
  });

  it('handles astral neighbours around spaceless titles (T-11)', () => {
    // Emoji (astral symbol, not a letter): does not invalidate.
    expect(match('😀机器学习', ['机器学习'])).toHaveLength(1);
    expect(match('机器学习😀', ['机器学习'])).toHaveLength(1);
    // U+10000 is an astral LETTER: glued spaced-script letter invalidates.
    expect(match('\u{10000}机器学习', ['机器学习'])).toHaveLength(0);
    expect(match('机器学习\u{10000}', ['机器学习'])).toHaveLength(0);
    // Lone low surrogate at index 0: step-back must not read before start.
    expect(match('\uDC00机器学习', ['机器学习'])).toHaveLength(1);
  });

  it('measures minimum length on the original term, not the folded form', () => {
    // ß folds to "ss" (length 2) but is ONE character: min 2 must block it.
    const matches = match('die Strasse ist lang', ['ß'], {
      minimumTitleLength: 2,
    });
    expect(matches).toHaveLength(0);
  });

  it('produces identical matches when reused as a prepared index', () => {
    const terms = [
      { term: 'Machine Learning', title: 'Machine Learning' },
      { term: 'Learning', title: 'Learning' },
    ];
    const body = 'Learning beats machine learning';
    const raw = findTitleMatches(body, terms, SETTINGS_BASE);
    const prepared = prepareTitleIndex(terms, { ignoreAccents: true });
    const viaPrepared = findTitleMatches(body, prepared, SETTINGS_BASE);
    expect(viaPrepared).toEqual(raw);
    // Reuse is stateless (T-18): global patterns carry no lastIndex
    // leakage between notes of a vault run, even interleaved.
    expect(findTitleMatches(body, prepared, SETTINGS_BASE)).toEqual(raw);
    findTitleMatches('an unrelated body', prepared, SETTINGS_BASE);
    expect(findTitleMatches(body, prepared, SETTINGS_BASE)).toEqual(raw);
  });

  it('drops terms whose canonical title would break wikilink syntax (S-01)', () => {
    // A crafted basename/alias must never be indexed for wikilink output:
    // `]]` breakout, pipe spoofing, and `#` anchor spoofing repros.
    for (const title of [
      'Evil]] [[PrivateNote',
      'RealTarget|Fake Display',
      'Note#Secret Heading',
      'Note^block',
    ]) {
      const prepared = prepareTitleIndex([{ term: 'innocentword', title }], {
        ignoreAccents: true,
      });
      expect(prepared.patterns).toHaveLength(0);
    }
  });

  it('keeps structurally-deviant titles for markdown output (S-01)', () => {
    // Markdown targets are percent-encoded, so `#`/`|` titles stay
    // linkable there; a newline in a title is still dropped.
    const prepared = prepareTitleIndex(
      [
        { term: 'C# Guide', title: 'C# Guide' },
        { term: 'pipe', title: 'A|B' },
        { term: 'newline', title: 'A\nB' },
      ],
      { ignoreAccents: true, linkType: 'markdown' }
    );
    expect(prepared.patterns.map((p) => p.title)).toEqual(['C# Guide', 'A|B']);
  });

  it('drops terms carrying newlines or wikilink delimiters (S-01)', () => {
    const prepared = prepareTitleIndex(
      [
        { term: 'a]] ![[Private]] [[b', title: 'Target' },
        { term: 'line1\nline2', title: 'Target' },
        { term: 'clean', title: 'Target' },
      ],
      { ignoreAccents: true, linkType: 'markdown' }
    );
    expect(prepared.patterns.map((p) => p.term)).toEqual(['clean']);
  });
});

/**
 * Differential parity for the Aho-Corasick engine (PERF-1): an
 * independent reimplementation of the pre-AC per-term-regex pipeline
 * (candidate generation + protection filter + overlap pass) must
 * produce byte-identical matches on seeded token-soup corpora. The
 * oracle deliberately duplicates the old logic - test independence
 * beats DRY here (see dry-audit KEEP on test fixtures).
 */
describe('Aho-Corasick parity vs regex oracle', () => {
  const ORACLE_WORD_CHAR = /[\p{L}\p{N}_]/u;
  const ORACLE_SPACELESS =
    /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;

  function oracleCodePointBefore(text: string, index: number): string {
    if (index <= 0) {
      return '';
    }
    let at = index - 1;
    const unit = text.charCodeAt(at);
    if (unit >= 0xdc00 && unit <= 0xdfff && at > 0) {
      at -= 1;
    }
    const cp = text.codePointAt(at);
    return cp === undefined ? '' : String.fromCodePoint(cp);
  }
  function oracleCodePointAfter(text: string, index: number): string {
    if (index >= text.length) {
      return '';
    }
    const cp = text.codePointAt(index);
    return cp === undefined ? '' : String.fromCodePoint(cp);
  }
  function oracleSpacelessOk(
    text: string,
    start: number,
    end: number
  ): boolean {
    const invalidates = (char: string): boolean =>
      char !== '' &&
      ORACLE_WORD_CHAR.test(char) &&
      !ORACLE_SPACELESS.test(char);
    return (
      !invalidates(oracleCodePointBefore(text, start)) &&
      !invalidates(oracleCodePointAfter(text, end))
    );
  }

  // Oracle mirror of production simple-case folding (matcher.ts
  // foldCodePoint): admission keys fold ſ/ς/µ, so fold-colliding
  // terms claim one key (judge R1 D8) in oracle and engine alike;
  // the parity under test is AC scanning vs regex scanning, not the
  // admission policy (pinned separately by the D8 cases above).
  function oracleFold(text: string): string {
    let folded = '';
    for (const codePoint of text) {
      if (codePoint === 'ſ') {
        folded += 's';
      } else if (codePoint === 'ς') {
        folded += 'σ';
      } else if (codePoint === 'µ') {
        folded += 'μ';
      } else if (codePoint === 'İ') {
        folded += 'İ';
      } else {
        const lowered = codePoint.toLowerCase();
        folded += lowered.length === codePoint.length ? lowered : codePoint;
      }
    }
    return folded;
  }

  function oracleMatches(
    body: string,
    terms: ReadonlyArray<{ term: string; title: string }>,
    ignoreAccents: boolean
  ): TitleMatch[] {
    const layer = ignoreAccents
      ? stripAccentsWithMap(body)
      : { text: body, map: [] as number[] };
    const claimed = new Map<string, string>();
    const candidates: TitleMatch[] = [];
    // Replicate production pattern order (dedup by key, then longest-first
    // with key tie-break): candidate generation order decides equal
    // start+length overlaps via sort stability, so the oracle must
    // generate in the same order the old regex pipeline did.
    const ordered: Array<{
      normalized: string;
      title: string;
      key: string;
    }> = [];
    for (const { term, title } of terms) {
      const normalized = ignoreAccents ? stripAccentsWithMap(term).text : term;
      if (normalized.trim() === '') {
        continue;
      }
      const key = oracleFold(normalized);
      if (claimed.has(key)) {
        continue;
      }
      claimed.set(key, title);
      ordered.push({ normalized, title, key });
    }
    ordered.sort((a, b) =>
      a.normalized.length !== b.normalized.length
        ? b.normalized.length - a.normalized.length
        : a.key.localeCompare(b.key)
    );
    for (const { normalized, title } of ordered) {
      const spaceless = ORACLE_SPACELESS.test(normalized);
      const pattern = new RegExp(
        spaceless
          ? escapeRegExp(normalized)
          : `(?<![\\p{L}\\p{N}_])${escapeRegExp(normalized)}(?![\\p{L}\\p{N}_])`,
        'gui'
      );
      for (const m of layer.text.matchAll(pattern)) {
        const normStart = m.index;
        const normEnd = normStart + m[0].length;
        if (spaceless && !oracleSpacelessOk(layer.text, normStart, normEnd)) {
          continue;
        }
        const start = ignoreAccents
          ? (layer.map[normStart] ?? normStart)
          : normStart;
        const end = ignoreAccents
          ? normEnd >= layer.text.length
            ? body.length
            : (layer.map[normEnd] ?? body.length)
          : normEnd;
        candidates.push({
          start,
          end,
          title,
          matchedText: body.slice(start, end),
        });
      }
    }
    const ranges = computeProtectedRanges(body);
    const usable = candidates.filter(
      (c) => !ranges.some((r) => c.start < r.end && r.start < c.end)
    );
    usable.sort((a, b) =>
      a.start !== b.start
        ? a.start - b.start
        : b.end - b.start - (a.end - a.start)
    );
    const selected: TitleMatch[] = [];
    let lastEnd = -1;
    for (const c of usable) {
      if (c.start < lastEnd) {
        continue;
      }
      selected.push(c);
      lastEnd = c.end;
    }
    return selected;
  }

  it('produces identical matches on seeded token-soup corpora', () => {
    let seed = 0xac2026;
    const next = (): number => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const pick = <T>(items: readonly T[]): T => {
      const value = items[Math.floor(next() * items.length)];
      // Unreachable with a well-formed pool; keeps noUncheckedIndexedAccess happy.
      return value as T;
    };
    const TITLE_POOL = [
      'Machine Learning',
      'Learning',
      'Café',
      'cafe',
      'ſtop',
      'Stop',
      'μ',
      'µ',
      '机器学习',
      '深度学习',
      '日本',
      'Project X',
      'aa',
      'aaa',
      'aa a',
      'C++',
      'naïve',
      'Œuvre',
      'ŒUVRE œuvre',
      'Σigma',
      'ςigma',
    ];
    const TOKENS = [
      'the',
      ' ',
      'Machine',
      'Learning',
      'machine',
      'cafe',
      'Café',
      'CAFÉ',
      'ſtop',
      'Stop',
      'stop',
      'µ',
      'μ',
      '机器',
      '学习',
      '深度',
      '日本国',
      'Project',
      'X',
      'a',
      'aa',
      'aaa',
      'C++',
      'naïve',
      'Œuvre',
      'Σ',
      'ς',
      '!',
      '.',
      ',',
      '[[x]]',
      '`code`',
      '😀',
      '\u{10000}',
      '\t',
      'src/lib',
    ];
    for (let iteration = 0; iteration < 400; iteration += 1) {
      const termCount = 3 + Math.floor(next() * 6);
      const terms = new Set<string>();
      while (terms.size < termCount) {
        terms.add(pick(TITLE_POOL));
      }
      const termList = [...terms].map((title) => ({ term: title, title }));
      // One alias pair exercising term≠title mapping on some iterations.
      if (next() < 0.3) {
        termList.push({ term: 'coffeehouse', title: 'Café' });
      }
      let body = '';
      const tokenCount = 20 + Math.floor(next() * 80);
      for (let k = 0; k < tokenCount; k += 1) {
        body += pick(TOKENS);
        body += next() < 0.7 ? ' ' : '';
      }
      const ignoreAccents = iteration % 2 === 0;
      const actual = findTitleMatches(body, termList, {
        ignoreAccents,
        skipSelfReferences: false,
      });
      const expected = oracleMatches(body, termList, ignoreAccents);
      expect(actual).toEqual(expected);
    }
  });

  it('keeps foldedTerm length equal to normalizedLength', () => {
    const prepared = prepareTitleIndex(
      [
        { term: 'ſtop', title: 'ſtop' },
        { term: 'İstanbul', title: 'İstanbul' },
        { term: 'Œuvre', title: 'Œuvre' },
        { term: '机器学习', title: '机器学习' },
      ],
      { ignoreAccents: true }
    );
    for (const pattern of prepared.patterns) {
      expect(pattern.foldedTerm.length).toBe(pattern.normalizedLength);
    }
  });
});

describe('section terms (H2)', () => {
  it('carries the section on matches from section terms', () => {
    const prepared = prepareTitleIndex(
      [{ term: 'Setup', title: 'Project', section: 'Setup' }],
      { ignoreAccents: true }
    );
    const matches = findTitleMatches(
      'read the setup part',
      prepared,
      SETTINGS_BASE
    );
    expect(matches).toHaveLength(1);
    expect(matches[0]?.title).toBe('Project');
    expect(matches[0]?.section).toBe('Setup');
  });

  it('carries the owning entry path on section/learned matches (judge R1 F2)', () => {
    const prepared = prepareTitleIndex(
      [
        {
          term: 'Setup',
          title: 'Index',
          section: 'Setup',
          ownerPath: 'A/Index.md',
        },
      ],
      { ignoreAccents: true }
    );
    const matches = findTitleMatches('the setup part', prepared, SETTINGS_BASE);
    expect(matches).toHaveLength(1);
    expect(matches[0]?.ownerPath).toBe('A/Index.md');
  });

  it('folds İ by identity in accent-sensitive mode (coverage)', () => {
    const prepared = prepareTitleIndex(
      [{ term: 'İstanbul', title: 'İstanbul' }],
      { ignoreAccents: false }
    );
    const matches = findTitleMatches('in İstanbul now', prepared, {
      ignoreAccents: false,
      skipSelfReferences: false,
    });
    expect(matches).toHaveLength(1);
    expect(matches[0]?.matchedText).toBe('İstanbul');
  });

  it('consumes spaceless overlaps greedily (coverage)', () => {
    // Occurrences at 0/2/4 overlap: the first consumes to offset 4 and
    // the overlapping start at 2 is skipped (per-pattern consumption).
    const matches = match('学习学习学习', ['学习学习']);
    expect(matches).toHaveLength(1);
    expect(matches[0]?.matchedText).toBe('学习学习');
  });

  it('skips self-references through folded keys (judge R1 D8)', () => {
    const prepared = prepareTitleIndex([{ term: 'setup', title: 'Setup' }], {
      ignoreAccents: true,
    });
    const matches = findTitleMatches('the setup stuff', prepared, {
      ignoreAccents: true,
      skipSelfReferences: true,
      selfTitle: 'ſetup',
    });
    expect(matches).toHaveLength(0);
  });

  it('resolves fold collisions by first claimant with ambiguity reported (judge R1 D8)', () => {
    const prepared = prepareTitleIndex(
      [
        { term: 'ſetup', title: 'LongTitle' },
        { term: 'setup', title: 'ShortTitle' },
      ],
      { ignoreAccents: true }
    );
    expect(prepared.ambiguousTerms).toEqual(['setup']);
    expect(prepared.patterns).toHaveLength(1);
    const matches = findTitleMatches(
      'the setup stuff',
      prepared,
      SETTINGS_BASE
    );
    expect(matches).toHaveLength(1);
    expect(matches[0]?.title).toBe('LongTitle');
  });

  it('drops headings shared by several notes and counts them (unique-only)', () => {
    const prepared = prepareTitleIndex(
      [
        { term: 'Introduction', title: 'Alpha', section: 'Introduction' },
        { term: 'Introduction', title: 'Beta', section: 'Introduction' },
        { term: 'Setup', title: 'Alpha', section: 'Setup' },
      ],
      { ignoreAccents: true }
    );
    expect(prepared.ambiguousSectionCount).toBe(1);
    expect(
      prepared.patterns.some((pattern) => pattern.section === 'Introduction')
    ).toBe(false);
    expect(
      prepared.patterns.some((pattern) => pattern.section === 'Setup')
    ).toBe(true);
    const matches = findTitleMatches(
      'the Introduction and Setup parts',
      prepared,
      SETTINGS_BASE
    );
    expect(matches.map((m) => m.section)).toEqual(['Setup']);
  });

  it('treats the same heading in two duplicate-basename copies as ambiguous (R2-01)', () => {
    const prepared = prepareTitleIndex(
      [
        {
          term: 'Setup',
          title: 'Index',
          section: 'Setup',
          ownerPath: 'A/Index.md',
        },
        {
          term: 'Setup',
          title: 'Index',
          section: 'Setup',
          ownerPath: 'B/Index.md',
        },
      ],
      { ignoreAccents: true }
    );
    expect(prepared.ambiguousSectionCount).toBe(1);
    expect(
      prepared.patterns.some((pattern) => pattern.section === 'Setup')
    ).toBe(false);
  });

  it('drops learned surfaces claimed by two copies of one title (R2-01)', () => {
    const prepared = prepareTitleIndex(
      [
        { term: 'brew', title: 'Café', ownerPath: 'A/Café.md' },
        { term: 'brew', title: 'Café', ownerPath: 'B/Café.md' },
      ],
      { ignoreAccents: true }
    );
    expect(prepared.ambiguousTerms).toEqual(['brew']);
    expect(prepared.patterns).toHaveLength(0);
  });

  it('keeps a heading repeated within one note (still unique)', () => {
    const prepared = prepareTitleIndex(
      [
        { term: 'Setup', title: 'Alpha', section: 'Setup' },
        { term: 'Setup', title: 'Alpha', section: 'Setup' },
      ],
      { ignoreAccents: true }
    );
    expect(prepared.ambiguousSectionCount).toBe(0);
    expect(
      prepared.patterns.filter((pattern) => pattern.section === 'Setup')
    ).toHaveLength(1);
  });

  it('drops headings carrying link-syntax characters', () => {
    const prepared = prepareTitleIndex(
      [
        { term: 'A|B', title: 'Alpha', section: 'A|B' },
        { term: 'C# Guide', title: 'Alpha', section: 'C# Guide' },
        { term: 'Fine', title: 'Alpha', section: 'Fine' },
      ],
      { ignoreAccents: true }
    );
    expect(prepared.patterns.map((pattern) => pattern.section)).toEqual([
      'Fine',
    ]);
    expect(prepared.ambiguousSectionCount).toBe(0);
  });
});
