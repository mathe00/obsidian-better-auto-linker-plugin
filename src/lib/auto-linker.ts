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
import { buildLink, hasUnsafeWikilinkTarget } from './link-builder';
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

/**
 * Groups entries by title, preserving entry order within each group
 * (path order, as supplied). Built ONCE per command run by the host and
 * passed in via {@link ProcessNoteArgs.entriesByTitle} (perf audit
 * PERF-2): rebuilding it per note made vault runs O(notes x entries)
 * before any matching happened.
 */
export function groupEntriesByTitle(
  entries: readonly NoteIndexEntry[]
): Map<string, NoteIndexEntry[]> {
  const groups = new Map<string, NoteIndexEntry[]>();
  for (const entry of entries) {
    const group = groups.get(entry.title);
    if (group === undefined) {
      groups.set(entry.title, [entry]);
    } else {
      group.push(entry);
    }
  }
  return groups;
}

/**
 * Titles owned by more than one entry, in first-appearance order.
 * Pure (test audit EX-2): command previews report these so users know
 * bare-title links are disambiguated by folder, never silently guessed.
 */
export function duplicateTitlesOf(
  entries: readonly NoteIndexEntry[]
): string[] {
  return [...groupEntriesByTitle(entries).entries()]
    .filter(([, group]) => group.length > 1)
    .map(([title]) => title);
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
   * Title → entries grouping built once per run (see
   * {@link groupEntriesByTitle}); built on the spot when absent
   * (single-note/test callers).
   */
  readonly entriesByTitle?:
    ReadonlyMap<string, readonly NoteIndexEntry[]> | undefined;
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
  /**
   * Optional markdown-target resolver (host-provided): converts the
   * resolved entry path into the vault-preferred markdown target
   * (shortest/relative/absolute, via `fileToLinktext`) for the note
   * being processed. Return `undefined` to keep the entry path.
   */
  readonly markdownTargetFor?:
    | ((
        entryPath: string,
        sourcePath: string | undefined
      ) => string | undefined)
    | undefined;
  /**
   * Authoritative opt-out from the host's parsed frontmatter (security
   * audit S-05): when true the note is never rewritten, unioned with the
   * pure text parser below — either source opting out wins, so spellings
   * the hand parser misses (quoted keys, flow maps, duplicate keys) are
   * still honored exactly as Obsidian's YAML reads them.
   */
  readonly frontmatterOptOut?: boolean | undefined;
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
  /**
   * Effective link target path used for this link (entry path, or the
   * host resolver's markdown target), when known.
   */
  readonly targetPath?: string | undefined;
  /** Folder-qualified wikilink target for duplicate basenames. */
  readonly qualifiedTarget?: string | undefined;
  /** Whether the match sits on a table row (pipe must be escaped). */
  readonly inTable: boolean;
}

/** Collects pre-run contents of changed notes so a run can be undone. */
export interface SnapshotCollector {
  readonly contents: Map<string, string>;
  bytes: number;
  truncated: boolean;
}

/** Hard cap on undo-snapshot memory (roughly 32 MiB of note text). */
export const SNAPSHOT_MAX_BYTES = 32 * 1024 * 1024;

/** Creates an empty undo-snapshot collector. */
export function createSnapshotCollector(): SnapshotCollector {
  return { contents: new Map<string, string>(), bytes: 0, truncated: false };
}

/**
 * Stores one pre-run content in the collector, honoring the size cap.
 * Re-capturing a path REPLACES its previous content (gate decision
 * T-17): the byte total always equals the sum over current contents,
 * computed atomically — if the replacement would exceed the cap the
 * collector latches truncated and keeps the previous entry untouched.
 */
export function captureSnapshotContent(
  collector: SnapshotCollector,
  path: string,
  content: string
): void {
  if (collector.truncated) {
    return;
  }
  const previous = collector.contents.get(path);
  const previousBytes = previous === undefined ? 0 : previous.length * 2;
  const nextBytes = collector.bytes - previousBytes + content.length * 2;
  if (nextBytes > SNAPSHOT_MAX_BYTES) {
    collector.truncated = true;
    return;
  }
  collector.contents.set(path, content);
  collector.bytes = nextBytes;
}

/** Removes a captured entry (e.g. its write failed after capture). */
export function discardSnapshotContent(
  collector: SnapshotCollector,
  path: string
): void {
  const removed = collector.contents.get(path);
  if (removed !== undefined) {
    collector.bytes -= removed.length * 2;
    collector.contents.delete(path);
  }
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
    linkType: settings.linkType,
  });
}

/**
 * Whether a frontmatter block opts this note out of auto-linking:
 * `better-auto-linker: off` (also `false`/`no`, case-insensitive).
 */
/**
 * Whether a parsed frontmatter VALUE opts the note out: boolean `false`
 * or the strings `off`/`false`/`no` (case-insensitive, trimmed). This is
 * the host-side check (security audit S-05) — unioned with the pure text
 * parser {@link hasAutoLinkOptOut} so YAML spellings the parser cannot
 * see (quoted keys, flow mappings, duplicate keys) still protect the note.
 */
export function isAutoLinkOptOutValue(value: unknown): boolean {
  if (value === false) {
    return true;
  }
  if (typeof value !== 'string') {
    return false;
  }
  const lowered = value.trim().toLowerCase();
  return lowered === 'off' || lowered === 'false' || lowered === 'no';
}

export function hasAutoLinkOptOut(frontmatter: string): boolean {
  const isOptOutValue = (value: string): boolean =>
    isAutoLinkOptOutValue(value);
  // Block-scalar tracking: lines inside a `key: |`/`>` block are literal
  // text, never keys - an example opt-out line quoted there must not
  // silently opt the whole note out. When the block scalar IS our key's
  // value, only the FULL unfolded scalar decides (a first line of "off"
  // followed by more content is a different value).
  let blockScalarKeyIndent: number | null = null;
  let blockScalarValueLines: string[] | null = null;
  // Minimum indent of any mapping key seen so far: the opt-out key only
  // counts at the top level, i.e. at that minimum - a consistently
  // indented frontmatter block still counts, a nested lookalike doesn't.
  let minKeyIndent = Number.POSITIVE_INFINITY;
  const decideBlockScalar = (): boolean | null =>
    blockScalarValueLines === null
      ? null
      : isOptOutValue(blockScalarValueLines.join(' ').trim().toLowerCase());
  for (const line of frontmatter.split('\n')) {
    const indent = line.length - line.trimStart().length;
    const isBlank = line.trim() === '';
    if (blockScalarKeyIndent !== null) {
      if (isBlank || indent > blockScalarKeyIndent) {
        if (blockScalarValueLines !== null && !isBlank) {
          blockScalarValueLines.push(line.trim());
        }
        continue;
      }
      const decided = decideBlockScalar();
      if (decided !== null) {
        return decided;
      }
      blockScalarKeyIndent = null;
      blockScalarValueLines = null;
    }
    const blockScalar = /^(\s*)(?:[\w.-]+)\s*:\s*[|>][+-]?\s*(?:#.*)?$/.exec(
      line
    );
    if (blockScalar !== null) {
      blockScalarKeyIndent = (blockScalar[1] ?? '').length;
      minKeyIndent = Math.min(minKeyIndent, blockScalarKeyIndent);
      blockScalarValueLines =
        /^\s*better-auto-linker\s*:/u.test(line) &&
        blockScalarKeyIndent === minKeyIndent
          ? []
          : null;
      continue;
    }
    const keyMatch = /^(\s*)[\w.-]+\s*:/u.exec(line);
    if (keyMatch !== null) {
      minKeyIndent = Math.min(minKeyIndent, (keyMatch[1] ?? '').length);
    }
    // Top-level keys only (at the block's minimum key indent): a nested
    // lookalike key is not this note's opt-out property.
    const match = /^(\s*)better-auto-linker\s*:\s*(.+?)\s*$/.exec(line);
    if (match === null || (match[1] ?? '').length !== minKeyIndent) {
      continue;
    }
    let raw = (match[2] ?? '').trim();
    // YAML scalar forms: quoted values keep their quotes in a naive
    // token grab, and a trailing ` # comment` is not part of the value.
    if (raw.startsWith('"') || raw.startsWith("'")) {
      const quote = raw.charAt(0);
      const closing = raw.indexOf(quote, 1);
      raw = closing === -1 ? raw.slice(1) : raw.slice(1, closing);
    } else {
      raw = (raw.split(/\s+#/u)[0] ?? '').trim();
    }
    const value = raw.toLowerCase();
    return isOptOutValue(value);
  }
  return decideBlockScalar() ?? false;
}

/** Whether the line containing `offset` carries an unescaped `|` (table row). */
function lineHasUnescapedPipe(body: string, offset: number): boolean {
  const lineStart = body.lastIndexOf('\n', Math.max(0, offset - 1)) + 1;
  const lineEnd = body.indexOf('\n', offset);
  const line = body.slice(lineStart, lineEnd === -1 ? body.length : lineEnd);
  return /(?<!\\)\|/u.test(line);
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

  if (args.frontmatterOptOut === true || hasAutoLinkOptOut(frontmatter)) {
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
  // so resolution stays deterministic either way. The grouping arrives
  // prebuilt from the run bundle (PERF-2); single-note callers build it
  // here once for this note.
  const entriesByTitle =
    args.entriesByTitle ?? groupEntriesByTitle(args.entries);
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
  const enrichedMatches: Array<{
    readonly title: string;
    readonly matchedText: string;
    readonly start: number;
    readonly end: number;
    readonly targetPath: string | undefined;
    readonly qualifiedTarget: string | undefined;
    readonly inTable: boolean;
  }> = [];
  for (const match of matches) {
    const entryPath = resolvePath(match.title);
    const duplicateCount = entriesByTitle.get(match.title)?.length ?? 0;
    // Folder-qualify wikilink targets when the basename is ambiguous, so
    // the same-folder resolution is actually materialized in the link.
    // A crafted folder name carrying wikilink syntax would break out of
    // the emitted link (S-01): fall back to the bare title then — the
    // folder-qualified form is an optimization, never worth unsafe syntax.
    const qualifiedCandidate =
      duplicateCount > 1 && entryPath !== undefined
        ? entryPath.replace(/\.md$/iu, '')
        : undefined;
    const qualifiedTarget =
      qualifiedCandidate !== undefined &&
      !hasUnsafeWikilinkTarget(qualifiedCandidate)
        ? qualifiedCandidate
        : undefined;
    const inTable = lineHasUnescapedPipe(body, match.start);
    let effectivePath = entryPath;
    if (
      args.settings.linkType === 'markdown' &&
      entryPath !== undefined &&
      args.markdownTargetFor !== undefined
    ) {
      effectivePath =
        args.markdownTargetFor(entryPath, args.sourcePath) ?? entryPath;
    }
    parts.push(body.slice(cursor, match.start));
    parts.push(
      buildLink(match, effectivePath, args.settings, {
        qualifiedTarget,
        escapePipeForTable: inTable,
      })
    );
    enrichedMatches.push({
      title: match.title,
      matchedText: match.matchedText,
      start: match.start,
      end: match.end,
      // Effective path actually used at apply time (post markdown
      // resolver), so previews render the exact target that will land.
      targetPath: effectivePath,
      qualifiedTarget,
      inTable,
    });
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
    details: enrichedMatches.map((match) => ({
      title: match.title,
      matchedText: match.matchedText,
      start: frontmatterLength + match.start,
      end: frontmatterLength + match.end,
      targetPath: match.targetPath,
      qualifiedTarget: match.qualifiedTarget,
      inTable: match.inTable,
    })),
    optedOut: false,
  };
}
