/** Tests for settings normalization, including legacy data.json migration. */

import { describe, expect, it } from 'vitest';
import {
  MAX_SETTINGS_LIST_ENTRIES,
  MAX_SETTINGS_LIST_ENTRY_CHARS,
  cloneSettings,
  createDefaultSettings,
  createExcludedFolderPredicate,
  isPathExcluded,
  normalizeExcludedFolders,
  normalizeIgnoredTitles,
  normalizePluginSettings,
  parseExcludedFoldersText,
  parseIgnoredTitlesText,
} from './types';

describe('normalizePluginSettings', () => {
  it('returns defaults for garbage input', () => {
    expect(normalizePluginSettings(undefined)).toEqual(createDefaultSettings());
    expect(normalizePluginSettings(null)).toEqual(createDefaultSettings());
    expect(normalizePluginSettings(42)).toEqual(createDefaultSettings());
    expect(normalizePluginSettings(['nope'])).toEqual(createDefaultSettings());
  });

  it('accepts valid complete settings', () => {
    const saved = {
      ...createDefaultSettings(),
      linkType: 'markdown' as const,
      preserveCase: false,
      ignoreAccents: false,
      skipSelfReferences: false,
      excludedFolders: ['Archive'],
    };
    expect(normalizePluginSettings(saved)).toEqual(saved);
  });

  it('rejects unknown link types', () => {
    const result = normalizePluginSettings({ linkType: 'html' });
    expect(result.linkType).toBe('wikilink');
  });

  it('coerces malformed booleans to defaults', () => {
    const result = normalizePluginSettings({
      preserveCase: 'yes',
      ignoreAccents: 1,
    });
    expect(result.preserveCase).toBe(true);
    expect(result.ignoreAccents).toBe(true);
  });

  it('sanitizes excluded folders (trim, drop empties, drop non-strings)', () => {
    const result = normalizePluginSettings({
      excludedFolders: [' Archive ', '', 42, null],
    });
    expect(result.excludedFolders).toEqual(['Archive']);
    const slashed = normalizePluginSettings({
      excludedFolders: ['/Archive/', './Templates'],
    });
    expect(slashed.excludedFolders).toEqual(['Archive', 'Templates']);
  });

  it('normalizes excluded folder spellings (slashes, ./, trailing /)', () => {
    expect(
      normalizeExcludedFolders(['/Archive/', './Templates', ' Archive '])
    ).toEqual(['Archive', 'Templates']);
    expect(normalizeExcludedFolders(['Archive//', 'Archive'])).toEqual([
      'Archive',
    ]);
    // Combined spellings a fixed-order strip loop would miss:
    expect(normalizeExcludedFolders(['/./Archive'])).toEqual(['Archive']);
    expect(normalizeExcludedFolders(['Templates//Sub'])).toEqual([
      'Templates/Sub',
    ]);
    expect(normalizeExcludedFolders(['Templates/./Sub/'])).toEqual([
      'Templates/Sub',
    ]);
    expect(normalizeExcludedFolders(['.'])).toEqual([]);
    expect(normalizeExcludedFolders(['', '  ', '/'])).toEqual([]);
    expect(normalizeExcludedFolders('Archive')).toEqual([]);
    expect(normalizeExcludedFolders(undefined)).toEqual([]);
  });

  it('parses the textarea (one folder per line, blank lines dropped)', () => {
    expect(
      parseExcludedFoldersText('Archive\n\n Templates \n/Archive/')
    ).toEqual(['Archive', 'Templates']);
    expect(parseExcludedFoldersText('')).toEqual([]);
  });

  it('matches excluded folders on a path-segment boundary only', () => {
    expect(isPathExcluded('Archive/Note.md', ['Archive'])).toBe(true);
    expect(isPathExcluded('Archive', ['Archive'])).toBe(true);
    expect(isPathExcluded('Archive2/Neighbour Note.md', ['Archive'])).toBe(
      false
    );
    expect(isPathExcluded('Archive-old/Note.md', ['Archive'])).toBe(false);
    expect(isPathExcluded('Archive/Note.md', ['/Archive/'])).toBe(true);
    expect(isPathExcluded('Archive/Note.md', [])).toBe(false);
    expect(isPathExcluded('Archive/Note.md', [''])).toBe(false);
  });

  it('resolves .. segments instead of failing open (S-04)', () => {
    expect(normalizeExcludedFolders(['Archive/../Archive'])).toEqual([
      'Archive',
    ]);
    expect(normalizeExcludedFolders(['../Archive'])).toEqual(['Archive']);
    expect(normalizeExcludedFolders(['a/b/../../c'])).toEqual(['c']);
    expect(isPathExcluded('Archive/Note.md', ['../Archive'])).toBe(true);
  });

  it('matches excluded folders case-insensitively (S-04)', () => {
    expect(isPathExcluded('Archive/Note.md', ['archive'])).toBe(true);
    expect(isPathExcluded('archive/Note.md', ['ARCHIVE'])).toBe(true);
    expect(isPathExcluded('Archive2/Note.md', ['archive'])).toBe(false);
  });

  it('caps persisted list settings (S-03)', () => {
    const many = Array.from(
      { length: MAX_SETTINGS_LIST_ENTRIES + 50 },
      (_, i) => `Folder${i}`
    );
    expect(normalizeExcludedFolders(many)).toHaveLength(
      MAX_SETTINGS_LIST_ENTRIES
    );
    const hugeEntry = 'x'.repeat(MAX_SETTINGS_LIST_ENTRY_CHARS + 1);
    expect(normalizeExcludedFolders([hugeEntry, 'Keep'])).toEqual(['Keep']);
    expect(normalizeIgnoredTitles([hugeEntry, 'Keep'])).toEqual(['Keep']);
    const manyTitles = Array.from(
      { length: MAX_SETTINGS_LIST_ENTRIES + 50 },
      (_, i) => `Title${i}`
    );
    expect(normalizeIgnoredTitles(manyTitles)).toHaveLength(
      MAX_SETTINGS_LIST_ENTRIES
    );
  });

  it('builds a reusable exclusion predicate (S-03)', () => {
    const test = createExcludedFolderPredicate(['Archive', 'Templates/Sub']);
    expect(test('Archive/Note.md')).toBe(true);
    expect(test('templates/sub/Note.md')).toBe(true);
    expect(test('Archive2/Note.md')).toBe(false);
    expect(createExcludedFolderPredicate([])('Archive/Note.md')).toBe(false);
  });

  it('migrates legacy v1 settings silently', () => {
    // The old JS plugin persisted these keys; unknown ones must be ignored
    // while `excludedFolders` carries over for free.
    const legacy = {
      excludedFolders: ['Private'],
      pageSize: 10,
      enableWikiLinks: true,
      respectCase: false,
      excludeFrontmatter: true,
      noteTitlesCache: [{ title: 'Old', path: 'Old.md' }],
      cacheUpToDate: true,
    };
    const result = normalizePluginSettings(legacy);
    expect(result.excludedFolders).toEqual(['Private']);
    expect(result.linkType).toBe('wikilink');
    expect(Object.hasOwn(result, 'pageSize')).toBe(false);
    expect(Object.hasOwn(result, 'noteTitlesCache')).toBe(false);
  });

  it('defaults the v2.1 settings sensibly', () => {
    const defaults = createDefaultSettings();
    expect(defaults.includeAliases).toBe(true);
    expect(defaults.includeLearnedAliases).toBe(true);
    expect(defaults.includeSectionLinks).toBe(false);
    expect(defaults.minimumTitleLength).toBe(2);
    expect(defaults.ignoredTitles).toEqual([]);
    expect(defaults.skipHeadings).toBe(false);
    expect(defaults.firstOccurrenceOnly).toBe(false);
    expect(defaults.previewBeforeApply).toBe(true);
  });

  it('validates minimumTitleLength as an integer in range', () => {
    expect(
      normalizePluginSettings({ minimumTitleLength: 5 }).minimumTitleLength
    ).toBe(5);
    expect(
      normalizePluginSettings({ minimumTitleLength: 0 }).minimumTitleLength
    ).toBe(2);
    expect(
      normalizePluginSettings({ minimumTitleLength: 11 }).minimumTitleLength
    ).toBe(2);
    expect(
      normalizePluginSettings({ minimumTitleLength: 2.5 }).minimumTitleLength
    ).toBe(2);
    expect(
      normalizePluginSettings({ minimumTitleLength: '3' }).minimumTitleLength
    ).toBe(2);
    // Exact bounds are accepted (off-by-one mutants at the range check).
    expect(
      normalizePluginSettings({ minimumTitleLength: 1 }).minimumTitleLength
    ).toBe(1);
    expect(
      normalizePluginSettings({ minimumTitleLength: 10 }).minimumTitleLength
    ).toBe(10);
  });

  it('clones settings with independent list arrays (EX-2)', () => {
    const original = {
      ...createDefaultSettings(),
      excludedFolders: ['Archive'],
      ignoredTitles: ['Noise'],
    };
    const clone = cloneSettings(original);
    expect(clone).toEqual(original);
    clone.excludedFolders.push('Mutated');
    clone.ignoredTitles.push('Mutated');
    expect(original.excludedFolders).toEqual(['Archive']);
    expect(original.ignoredTitles).toEqual(['Noise']);
  });

  it('coerces malformed v2.1 booleans to defaults', () => {
    const result = normalizePluginSettings({
      includeAliases: 'yes',
      includeLearnedAliases: 'yes',
      skipHeadings: 1,
      previewBeforeApply: null,
    });
    expect(result.includeAliases).toBe(true);
    expect(result.includeLearnedAliases).toBe(true);
    expect(result.skipHeadings).toBe(false);
    expect(result.previewBeforeApply).toBe(true);
  });

  it('sanitizes ignored titles (trim, dedupe case-insensitively, keep spaces)', () => {
    expect(
      normalizeIgnoredTitles([
        ' TODO ',
        'todo',
        '',
        42,
        'Machine Learning',
        null,
      ])
    ).toEqual(['TODO', 'Machine Learning']);
    expect(normalizeIgnoredTitles('TODO')).toEqual([]);
    expect(
      normalizePluginSettings({ ignoredTitles: 'x' }).ignoredTitles
    ).toEqual([]);
  });

  it('parses the ignored-titles textarea (one term per line)', () => {
    expect(parseIgnoredTitlesText('TODO\n\n Introduction \n')).toEqual([
      'TODO',
      'Introduction',
    ]);
    expect(parseIgnoredTitlesText('')).toEqual([]);
  });
});
