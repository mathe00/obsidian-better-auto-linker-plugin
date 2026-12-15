/** Unit tests for the title matching engine. */

import { describe, expect, it } from 'vitest';
import { findTitleMatches, prepareTitleIndex } from './matcher';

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
