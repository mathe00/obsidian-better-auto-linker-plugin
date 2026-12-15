/**
 * Shared domain types for the Better Auto Linker plugin.
 * Everything here is plain data - no Obsidian or DOM imports - so it can be
 * unit tested in isolation.
 */

/** Link syntaxes a matched title can be converted into. */
export type LinkType = 'wikilink' | 'simple-wikilink' | 'markdown';

/** All values are valid members of {@link LinkType}. */
export const LINK_TYPES: readonly LinkType[] = [
  'wikilink',
  'simple-wikilink',
  'markdown',
];

/** Type guard narrowing an arbitrary string to a {@link LinkType}. */
export function isLinkType(value: string): value is LinkType {
  return (LINK_TYPES as readonly string[]).includes(value);
}

/** Global plugin settings, persisted by Obsidian in `data.json`. */
export interface AutoLinkerSettings {
  /**
   * Syntax used for created links:
   * - `wikilink`: `[[Title|matched text]]` (falls back to `[[Title]]` when
   *   the alias would be identical).
   * - `simple-wikilink`: always `[[Title]]`.
   * - `markdown`: `[matched text](encoded/path.md)`.
   */
  linkType: LinkType;
  /** Keep the casing of the text as found in the note (alias / label). */
  preserveCase: boolean;
  /** Match titles regardless of accents (`cafe` links to "Café"). */
  ignoreAccents: boolean;
  /** Never link a note's own title inside itself. */
  skipSelfReferences: boolean;
  /** Notes under these vault-relative folder prefixes are never touched. */
  excludedFolders: string[];
  /**
   * Also match frontmatter aliases (and the `title` property) of each note,
   * not only its file name. A matched alias links to the canonical note
   * title, keeping the typed alias as display text.
   */
  includeAliases: boolean;
  /**
   * Shortest term (title or alias, original spelling) that may be linked,
   * in characters (code points, NFC). Guards against one-letter titles
   * linking every "a" in the vault. Range 1–10, default 2.
   */
  minimumTitleLength: number;
  /**
   * Terms (compared case- and, when enabled, accent-insensitively) that are
   * never turned into links, even when a note carries the same title.
   */
  ignoredTitles: string[];
  /** Never create links inside ATX heading lines (`# …`). */
  skipHeadings: boolean;
  /** Link only the first occurrence of each title within a note. */
  firstOccurrenceOnly: boolean;
  /**
   * Show a preview (reviewable selections) before applying changes. When
   * off, commands apply immediately (the vault still gets its confirmation
   * dialog).
   */
  previewBeforeApply: boolean;
}

/** Smallest accepted {@link AutoLinkerSettings.minimumTitleLength}. */
export const MINIMUM_TITLE_LENGTH_MIN = 1;
/** Largest accepted {@link AutoLinkerSettings.minimumTitleLength}. */
export const MINIMUM_TITLE_LENGTH_MAX = 10;

/**
 * Normalizes one user-typed folder path segment-wise: split on `/`, trim
 * each segment, drop empty and `.` segments, rejoin. This makes every
 * natural spelling mean the same vault-relative folder — `Archive`,
 * `/Archive`, `./Archive`, `Archive/`, `/./Archive`, `Templates//Sub`,
 * `Templates/./Sub` — including combinations a fixed-order strip loop
 * would miss. A lone `.` or `/` normalizes to the empty string.
 */
function normalizeExcludedFolder(folder: string): string {
  return folder
    .split('/')
    .map((segment) => segment.trim())
    .filter((segment) => segment !== '' && segment !== '.')
    .join('/');
}

/**
 * Normalizes an arbitrary excluded-folders value into a clean list:
 * strings only, normalized via {@link normalizeExcludedFolder}, empties
 * dropped, duplicates removed (first occurrence wins). Non-array input
 * yields an empty list.
 */
export function normalizeExcludedFolders(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const seen = new Set<string>();
  const folders: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') {
      continue;
    }
    const normalized = normalizeExcludedFolder(item);
    if (normalized === '' || seen.has(normalized)) {
      continue;
    }
    seen.add(normalized);
    folders.push(normalized);
  }
  return folders;
}

/**
 * Parses the Excluded Folders textarea content (one folder per line)
 * into the normalized list that gets persisted.
 */
export function parseExcludedFoldersText(text: string): string[] {
  return normalizeExcludedFolders(text.split('\n'));
}

/**
 * Normalizes an arbitrary ignored-titles value into a clean list: strings
 * only, trimmed, empties dropped, duplicates removed case-insensitively
 * (first occurrence wins, original spelling kept). Unlike folder paths,
 * inner spaces are significant and preserved ("Machine Learning" stays
 * one term). Non-array input yields an empty list.
 */
export function normalizeIgnoredTitles(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const seen = new Set<string>();
  const titles: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') {
      continue;
    }
    const trimmed = item.trim();
    const key = trimmed.toLowerCase();
    if (trimmed === '' || seen.has(key)) {
      continue;
    }
    seen.add(key);
    titles.push(trimmed);
  }
  return titles;
}

/**
 * Parses the Ignored Titles textarea content (one term per line) into the
 * normalized list that gets persisted.
 */
export function parseIgnoredTitlesText(text: string): string[] {
  return normalizeIgnoredTitles(text.split('\n'));
}

/**
 * Whether a vault-relative path lives under one of the excluded folders.
 * Matching is on a path-segment boundary: excluding `Archive` covers
 * `Archive/Note.md` but NOT `Archive2/Note.md` or `Archive-old/Note.md`.
 * Entries are normalized first, so `/Archive/` behaves like `Archive`.
 */
export function isPathExcluded(
  path: string,
  excludedFolders: readonly string[]
): boolean {
  return excludedFolders.some((folder) => {
    const normalized = normalizeExcludedFolder(folder);
    return (
      normalized !== '' &&
      (path === normalized || path.startsWith(`${normalized}/`))
    );
  });
}

/** Factory returning fresh defaults so callers never share mutable state. */
export function createDefaultSettings(): AutoLinkerSettings {
  return {
    linkType: 'wikilink',
    preserveCase: true,
    ignoreAccents: true,
    skipSelfReferences: true,
    excludedFolders: [],
    includeAliases: true,
    minimumTitleLength: 2,
    ignoredTitles: [],
    skipHeadings: false,
    firstOccurrenceOnly: false,
    previewBeforeApply: true,
  };
}

/**
 * Rebuild validated settings from arbitrary persisted data (`data.json`).
 *
 * Unknown or malformed fields silently fall back to defaults, so a corrupted
 * file can never crash the plugin at startup. The legacy v1 plugin also
 * stored an `excludedFolders` string array; that key is reused as-is, which
 * migrates old installations for free.
 *
 * @param saved whatever `plugin.loadData()` returned
 */
export function normalizePluginSettings(saved: unknown): AutoLinkerSettings {
  const defaults = createDefaultSettings();
  if (typeof saved !== 'object' || saved === null || Array.isArray(saved)) {
    return defaults;
  }

  const fields = new Map(Object.entries(saved as Record<string, unknown>));

  const booleanOr = (key: string, fallback: boolean): boolean => {
    const value = fields.get(key);
    return typeof value === 'boolean' ? value : fallback;
  };

  const linkTypeCandidate = fields.get('linkType');
  const foldersCandidate = fields.get('excludedFolders');
  const ignoredCandidate = fields.get('ignoredTitles');
  const minLengthCandidate = fields.get('minimumTitleLength');
  const minimumTitleLength =
    typeof minLengthCandidate === 'number' &&
    Number.isInteger(minLengthCandidate) &&
    minLengthCandidate >= MINIMUM_TITLE_LENGTH_MIN &&
    minLengthCandidate <= MINIMUM_TITLE_LENGTH_MAX
      ? minLengthCandidate
      : defaults.minimumTitleLength;

  return {
    linkType:
      typeof linkTypeCandidate === 'string' && isLinkType(linkTypeCandidate)
        ? linkTypeCandidate
        : defaults.linkType,
    preserveCase: booleanOr('preserveCase', defaults.preserveCase),
    ignoreAccents: booleanOr('ignoreAccents', defaults.ignoreAccents),
    skipSelfReferences: booleanOr(
      'skipSelfReferences',
      defaults.skipSelfReferences
    ),
    excludedFolders: Array.isArray(foldersCandidate)
      ? normalizeExcludedFolders(foldersCandidate)
      : defaults.excludedFolders,
    includeAliases: booleanOr('includeAliases', defaults.includeAliases),
    minimumTitleLength,
    ignoredTitles: Array.isArray(ignoredCandidate)
      ? normalizeIgnoredTitles(ignoredCandidate)
      : defaults.ignoredTitles,
    skipHeadings: booleanOr('skipHeadings', defaults.skipHeadings),
    firstOccurrenceOnly: booleanOr(
      'firstOccurrenceOnly',
      defaults.firstOccurrenceOnly
    ),
    previewBeforeApply: booleanOr(
      'previewBeforeApply',
      defaults.previewBeforeApply
    ),
  };
}
