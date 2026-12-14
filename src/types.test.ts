/** Tests for settings normalization, including legacy data.json migration. */

import { describe, expect, it } from 'vitest';
import {
  createDefaultSettings,
  isPathExcluded,
  normalizeExcludedFolders,
  normalizePluginSettings,
  parseExcludedFoldersText,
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
      linkType: 'markdown',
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
});
