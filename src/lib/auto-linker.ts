/**
 * Orchestrator tying the pipeline together for one note.
 * Pure functions only - no Obsidian or DOM imports - so the full behavior is
 * unit-testable without mocks.
 */

import { splitFrontmatter } from './text';
import {
  findTitleMatches,
  prepareTitleIndex,
  type PreparedTitleIndex,
  type TitleTerm,
} from './matcher';
import { buildLink } from './link-builder';
import type { AutoLinkerSettings } from '../types';

/** One indexed note: basename without extension plus vault-relative path. */
export interface NoteIndexEntry {
  readonly title: string;
  readonly path: string;
  /** Frontmatter aliases of the note (empty/absent when none). */
  readonly aliases?: readonly string[] | undefined;
  /** Frontmatter `title` property, when the note declares one. */
  readonly frontmatterTitle?: string | undefined;
}

/** Arguments of {@link processNoteContent}. */
export interface ProcessNoteArgs {
  /** Full raw content of the note (frontmatter included). */
  readonly content: string;
  /** Index of candidate notes (title → path). */
  readonly entries: readonly NoteIndexEntry[];
  /** Active plugin settings. */
  readonly settings: AutoLinkerSettings;
  /** Basename of the processed note (enables self-reference skipping). */
  readonly selfTitle?: string | undefined;
  /** Vault-relative path of the note being processed (same-folder wins). */
  readonly sourcePath?: string | undefined;
  /**
   * Precompiled index for a whole run; when absent, one is built from
   * `entries` + `settings` for this single note.
   */
  readonly preparedIndex?: PreparedTitleIndex | undefined;
  /**
   * When set, only matches whose canonical title is in this set are
   * created (preview selections).
   */
  readonly onlyTitles?: ReadonlySet<string> | undefined;
}

/** One created link, positioned in the full content (frontmatter included). */
export interface ProcessedMatchDetail {
  /** Canonical note title the link points to. */
  readonly title: string;
  /** Exact text that was matched in the note. */
  readonly matchedText: string;
  /** Start offset in the full content (frontmatter included). */
  readonly start: number;
  /** End offset in the full content (exclusive). */
  readonly end: number;
}

/** Result of processing one note. */
export interface ProcessNoteResult {
  /** New content to persist (identical input when nothing changed). */
  readonly content: string;
  /** Whether {@link ProcessNoteResult.content} differs from the input. */
  readonly changed: boolean;
  /** Number of links created. */
  readonly linksCreated: number;
  /** Every link created, in document order (empty when unchanged). */
  readonly details: readonly ProcessedMatchDetail[];
  /** True when the note opts out via frontmatter (`better-auto-linker: off`). */
  readonly optedOut: boolean;
}

/**
 * Builds the flat term list for an index: every note's basename first,
 * then frontmatter `title`s, then aliases (when enabled). Order encodes
 * precedence for the prepared index's first-claimant-wins resolution:
 * an exact file name always beats another note's alias.
 */
export function buildTitleTerms(
  entries: readonly NoteIndexEntry[],
  includeAliases: boolean
): TitleTerm[] {
  const terms: TitleTerm[] = [];
  for (const entry of entries) {
    terms.push({ term: entry.title, title: entry.title });
  }
  if (includeAliases) {
    for (const entry of entries) {
      const fmTitle = entry.frontmatterTitle?.trim();
      if (fmTitle !== undefined && fmTitle !== '') {
        terms.push({ term: fmTitle, title: entry.title });
      }
    }
    for (const entry of entries) {
      for (const alias of entry.aliases ?? []) {
        const trimmed = alias.trim();
        if (trimmed !== '') {
          terms.push({ term: trimmed, title: entry.title });
        }
      }
    }
  }
  return terms;
}

/**
 * Compiles the reusable index for a whole command run from the entries
 * and settings (minimum length, ignored titles applied here, once).
 */
export function prepareIndexForEntries(
  entries: readonly NoteIndexEntry[],
  settings: AutoLinkerSettings
): PreparedTitleIndex {
  return prepareTitleIndex(buildTitleTerms(entries, settings.includeAliases), {
    ignoreAccents: settings.ignoreAccents,
    minimumTitleLength: settings.minimumTitleLength,
    ignoredTitles: settings.ignoredTitles,
  });
}

/**
 * Whether a frontmatter block opts this note out of auto-linking:
 * `better-auto-linker: off` (also `false`/`no`, case-insensitive).
 */
export function hasAutoLinkOptOut(frontmatter: string): boolean {
  for (const line of frontmatter.split('\n')) {
    const match = /^\s*better-auto-linker\s*:\s*(\S+)\s*$/.exec(line);
    if (match !== null) {
      const value = (match[1] ?? '').toLowerCase();
      return value === 'off' || value === 'false' || value === 'no';
    }
  }
  return false;
}

/** Vault folder of a path (`''` for notes at the vault root). */
function folderOf(path: string): string {
  const slash = path.lastIndexOf('/');
  return slash === -1 ? '' : path.slice(0, slash);
}

/**
 * Rewrites plain-text title mentions into links.
 *
 * The frontmatter is preserved verbatim; only the body is rewritten.
 * When several notes share the same basename, the shallowest
 * alphabetically-first path wins (the entries array is expected pre-sorted
 * by path, e.g. produced by the plugin's index builder).
 */
export function processNoteContent(args: ProcessNoteArgs): ProcessNoteResult {
  const unchanged: ProcessNoteResult = {
    content: args.content,
    changed: false,
    linksCreated: 0,
    details: [],
    optedOut: false,
  };

  const { frontmatter, body } = splitFrontmatter(args.content);

  if (hasAutoLinkOptOut(frontmatter)) {
    return { ...unchanged, optedOut: true };
  }

  const prepared =
    args.preparedIndex ?? prepareIndexForEntries(args.entries, args.settings);

  let matches = findTitleMatches(body, prepared, {
    ignoreAccents: args.settings.ignoreAccents,
    selfTitle: args.selfTitle,
    skipSelfReferences: args.settings.skipSelfReferences,
    skipHeadings: args.settings.skipHeadings,
  });

  if (args.onlyTitles !== undefined) {
    const wanted = args.onlyTitles;
    matches = matches.filter((match) => wanted.has(match.title));
  }
  if (args.settings.firstOccurrenceOnly) {
    const seenTitles = new Set<string>();
    matches = matches.filter((match) => {
      if (seenTitles.has(match.title)) {
        return false;
      }
      seenTitles.add(match.title);
      return true;
    });
  }
  if (matches.length === 0) {
    return unchanged;
  }

  // Title→path resolution: a candidate living in the source note's own
  // folder wins (mirroring Obsidian's link resolution), otherwise the
  // first entry in path order wins - entries arrive pre-sorted by path,
  // so resolution stays deterministic either way.
  const entriesByTitle = new Map<string, NoteIndexEntry[]>();
  for (const entry of args.entries) {
    const group = entriesByTitle.get(entry.title);
    if (group === undefined) {
      entriesByTitle.set(entry.title, [entry]);
    } else {
      group.push(entry);
    }
  }
  const sourceFolder =
    args.sourcePath === undefined ? undefined : folderOf(args.sourcePath);
  const resolvePath = (title: string): string | undefined => {
    const group = entriesByTitle.get(title);
    if (group === undefined || group.length === 0) {
      return undefined;
    }
    if (sourceFolder !== undefined && group.length > 1) {
      const sameFolder = group.find(
        (entry) => folderOf(entry.path) === sourceFolder
      );
      if (sameFolder !== undefined) {
        return sameFolder.path;
      }
    }
    return group[0]?.path;
  };

  // Rebuild the body around the kept matches.
  const parts: string[] = [];
  let cursor = 0;
  for (const match of matches) {
    parts.push(body.slice(cursor, match.start));
    parts.push(buildLink(match, resolvePath(match.title), args.settings));
    cursor = match.end;
  }
  parts.push(body.slice(cursor));
  const newBody = parts.join('');

  const finalContent = frontmatter + newBody;
  if (finalContent === args.content) {
    return unchanged;
  }
  const frontmatterLength = frontmatter.length;
  return {
    content: finalContent,
    changed: true,
    linksCreated: matches.length,
    details: matches.map((match) => ({
      title: match.title,
      matchedText: match.matchedText,
      start: frontmatterLength + match.start,
      end: frontmatterLength + match.end,
    })),
    optedOut: false,
  };
}
