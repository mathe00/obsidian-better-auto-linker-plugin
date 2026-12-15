/**
 * Unit tests for the learned-alias harvest filter (roadmap H1):
 * the pure seam receives already-resolved link records from the
 * metadata cache, so every case here is a record in, aliases out.
 */

import { describe, expect, it } from 'vitest';
import {
  harvestLearnedAliases,
  learnedAliasProposals,
  learnedAliasesByPath,
  type LearnedAliasRecord,
} from './learned-aliases';

function record(
  overrides: Partial<LearnedAliasRecord> = {}
): LearnedAliasRecord {
  return {
    displayText: 'coffeehouse',
    sourcePath: 'Notes/Morning.md',
    resolvedTitle: 'Café',
    resolvedPath: 'Places/Café.md',
    subpath: '',
    ...overrides,
  };
}

describe('harvestLearnedAliases', () => {
  it('learns the display surface of an existing piped link', () => {
    expect(harvestLearnedAliases([record()], true)).toEqual([
      { term: 'coffeehouse', title: 'Café', path: 'Places/Café.md', count: 1 },
    ]);
  });

  it('ignores records without display text (bare [[Title]] links)', () => {
    expect(
      harvestLearnedAliases([record({ displayText: undefined })], true)
    ).toEqual([]);
    expect(
      harvestLearnedAliases([record({ displayText: '  ' })], true)
    ).toEqual([]);
  });

  it('ignores a surface that is the resolved title itself', () => {
    expect(
      harvestLearnedAliases([record({ displayText: 'Café' })], true)
    ).toEqual([]);
    expect(
      harvestLearnedAliases([record({ displayText: 'cafe' })], true)
    ).toEqual([]);
    // Accent-sensitive runs keep "cafe" distinct from "Café".
    expect(
      harvestLearnedAliases([record({ displayText: 'cafe' })], false)
    ).toEqual([
      { term: 'cafe', title: 'Café', path: 'Places/Café.md', count: 1 },
    ]);
  });

  it('ignores subpath links (section/block displays teach nothing)', () => {
    expect(harvestLearnedAliases([record({ subpath: '#Menu' })], true)).toEqual(
      []
    );
    expect(
      harvestLearnedAliases([record({ subpath: '^abc123' })], true)
    ).toEqual([]);
  });

  it('ignores self-links', () => {
    expect(
      harvestLearnedAliases(
        [record({ resolvedPath: 'Notes/Morning.md' })],
        true
      )
    ).toEqual([]);
  });

  it('ignores markup-only and letter-less surfaces', () => {
    for (const displayText of ['***', '→', '123', '---']) {
      expect(harvestLearnedAliases([record({ displayText })], true)).toEqual(
        []
      );
    }
  });

  it('ignores surfaces carrying link-syntax characters (SEC-1)', () => {
    for (const displayText of ['a]]b', 'a|b', 'a#b', 'a^b', 'a[b', 'a\nb']) {
      expect(harvestLearnedAliases([record({ displayText })], true)).toEqual(
        []
      );
    }
  });

  it('keeps the surface as first written and merges accent/case variants', () => {
    const aliases = harvestLearnedAliases(
      [
        record({ displayText: 'CoffeeHouse' }),
        record({ displayText: 'coffeehouse', sourcePath: 'Other/Note.md' }),
        record({ displayText: 'COFFEEHOUSE' }),
      ],
      true
    );
    expect(aliases).toEqual([
      { term: 'CoffeeHouse', title: 'Café', path: 'Places/Café.md', count: 3 },
    ]);
  });

  it('keeps one surface for two titles (collision resolves downstream)', () => {
    const aliases = harvestLearnedAliases(
      [
        record(),
        record({
          resolvedTitle: 'Tea House',
          resolvedPath: 'Places/Tea House.md',
        }),
      ],
      true
    );
    expect(aliases).toHaveLength(2);
    expect(new Set(aliases.map((a) => a.title))).toEqual(
      new Set(['Café', 'Tea House'])
    );
  });

  it('keeps distinct surfaces for the same title', () => {
    const aliases = harvestLearnedAliases(
      [record(), record({ displayText: 'the café place' })],
      true
    );
    expect(aliases).toEqual([
      { term: 'coffeehouse', title: 'Café', path: 'Places/Café.md', count: 1 },
      {
        term: 'the café place',
        title: 'Café',
        path: 'Places/Café.md',
        count: 1,
      },
    ]);
  });

  it('trims surrounding whitespace from the surface', () => {
    expect(
      harvestLearnedAliases([record({ displayText: '  coffeehouse  ' })], true)
    ).toEqual([
      { term: 'coffeehouse', title: 'Café', path: 'Places/Café.md', count: 1 },
    ]);
  });
});

describe('learnedAliasProposals (O-3)', () => {
  const entries = [
    { title: 'Café', path: 'Places/Café.md', aliases: ['Coffeehouse'] },
    { title: 'Tea House', path: 'Places/Tea House.md' },
  ];

  it('proposes surfaces not already authored anywhere', () => {
    const proposals = learnedAliasProposals(
      [
        { term: 'brew spot', title: 'Café', path: 'Places/Café.md', count: 3 },
        {
          term: 'tea time',
          title: 'Tea House',
          path: 'Places/Tea House.md',
          count: 1,
        },
      ],
      entries,
      true
    );
    expect(proposals).toEqual([
      { term: 'brew spot', title: 'Café', count: 3 },
      { term: 'tea time', title: 'Tea House', count: 1 },
    ]);
  });

  it('skips surfaces already authored for that note (alias/title, normalized)', () => {
    const proposals = learnedAliasProposals(
      [
        {
          term: 'coffeehouse',
          title: 'Café',
          path: 'Places/Café.md',
          count: 2,
        },
        { term: 'CAFÉ', title: 'Café', path: 'Places/Café.md', count: 1 },
      ],
      entries,
      true
    );
    expect(proposals).toEqual([]);
  });

  it('skips surfaces claimed by another note authored data', () => {
    const proposals = learnedAliasProposals(
      [
        {
          term: 'Coffeehouse',
          title: 'Tea House',
          path: 'Places/Tea House.md',
          count: 2,
        },
      ],
      entries,
      true
    );
    expect(proposals).toEqual([]);
  });

  it('skips surfaces two learned titles claim (ambiguous)', () => {
    const proposals = learnedAliasProposals(
      [
        { term: 'hangout', title: 'Café', path: 'Places/Café.md', count: 2 },
        {
          term: 'Hangout',
          title: 'Tea House',
          path: 'Places/Tea House.md',
          count: 1,
        },
      ],
      entries,
      true
    );
    expect(proposals).toEqual([]);
  });

  it('skips ignored terms', () => {
    const proposals = learnedAliasProposals(
      [{ term: 'brew spot', title: 'Café', path: 'Places/Café.md', count: 1 }],
      entries,
      true,
      ['Brew Spot']
    );
    expect(proposals).toEqual([]);
  });
});

describe('harvest caps and proposal authored-data edges (coverage)', () => {
  it('caps distinct learned terms at MAX_LEARNED_ALIASES', () => {
    const records: LearnedAliasRecord[] = Array.from(
      { length: 10005 },
      (_, i) => record({ displayText: `surface${i}` })
    );
    expect(harvestLearnedAliases(records, true)).toHaveLength(10000);
  });

  it('excludes surfaces authored as frontmatter title, skips blank aliases', () => {
    const proposals = learnedAliasProposals(
      [
        {
          term: 'onboarding guide',
          title: 'Note 12',
          path: 'Note 12.md',
          count: 1,
        },
        {
          term: 'fresh surface',
          title: 'Blank FM',
          path: 'Blank FM.md',
          count: 1,
        },
      ],
      [
        {
          title: 'Note 12',
          frontmatterTitle: 'Onboarding Guide',
          aliases: ['  '],
        },
        { title: 'Blank FM', frontmatterTitle: '   ' },
      ],
      true
    );
    expect(proposals).toEqual([
      { term: 'fresh surface', title: 'Blank FM', count: 1 },
    ]);
  });

  it('keeps the first authored owner when two entries claim a surface', () => {
    const proposals = learnedAliasProposals(
      [{ term: 'hangout', title: 'B', path: 'B.md', count: 1 }],
      [
        { title: 'A', aliases: ['hangout'] },
        { title: 'B', aliases: ['hangout'] },
      ],
      true
    );
    // 'hangout' is authored for B itself, so it is not proposed.
    expect(proposals).toEqual([]);
  });
});

describe('learnedAliasesByPath', () => {
  it('groups surfaces under their resolved path in harvest order', () => {
    const byPath = learnedAliasesByPath([
      { term: 'coffeehouse', title: 'Café', path: 'Places/Café.md', count: 2 },
      {
        term: 'brew spot',
        title: 'Tea House',
        path: 'Places/Tea House.md',
        count: 1,
      },
      { term: 'café place', title: 'Café', path: 'Places/Café.md', count: 1 },
    ]);
    expect(byPath.get('Places/Café.md')).toEqual(['coffeehouse', 'café place']);
    expect(byPath.get('Places/Tea House.md')).toEqual(['brew spot']);
  });

  it('keeps duplicate-basename copies distinct (judge R1 D6)', () => {
    const aliases = harvestLearnedAliases(
      [
        record({ displayText: 'brew', resolvedPath: 'A/Café.md' }),
        record({ displayText: 'brew', resolvedPath: 'B/Café.md' }),
      ],
      true
    );
    expect(aliases).toHaveLength(2);
    const byPath = learnedAliasesByPath(aliases);
    expect(byPath.get('A/Café.md')).toEqual(['brew']);
    expect(byPath.get('B/Café.md')).toEqual(['brew']);
  });
});
