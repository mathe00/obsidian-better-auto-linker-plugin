/**
 * Orchestrator tying the pipeline together for one note.
 * Pure functions only - no Obsidian or DOM imports - so the full behavior is
 * unit-testable without mocks.
 */

import { splitFrontmatter } from './text';
import { computeProtectedRanges } from './protected-ranges';
import {
  findTitleMatches,
  prepareTitleIndex,
  surfaceKey,
  termKey,
  type MatchOptions,
  type PreparedTitleIndex,
  type PrepareIndexOptions,
  type TitleMatch,
  type TitleTerm,
} from './matcher';
import { buildLink, hasUnsafeWikilinkTarget } from './link-builder';
import { hasAutoLinkOptOut } from './opt-out';
import type { AutoLinkerSettings } from '../types';

/** One indexed note: basename without extension plus vault-relative path. */
export interface NoteIndexEntry {
  readonly title: string;
  readonly path: string;
  /** Frontmatter aliases of the note (empty/absent when none). */
  readonly aliases?: readonly string[] | undefined;
  /** Frontmatter `title` property, when the note declares one. */
  readonly frontmatterTitle?: string | undefined;
  /**
   * Surfaces learned from existing links to this note (`[[Title|alias]]`
   * display texts harvested per run, roadmap H1).
   */
  readonly learnedAliases?: readonly string[] | undefined;
  /**
   * Heading texts of the note, in document order (section-link terms,
   * roadmap H2; only the host's metadata cache knows them).
   */
  readonly headings?: readonly string[] | undefined;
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
   * When set, only matches whose (title, surface) selection key is in
   * this set are created (active-note preview selections, UX-08:
   * surfaces of one title are selectable independently). Composes
   * with {@link ProcessNoteArgs.onlyTitles} (both must pass).
   */
  readonly onlySurfaces?: ReadonlySet<string> | undefined;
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
  /** Heading the link points into (section matches only, roadmap H2). */
  readonly section?: string | undefined;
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
 * then frontmatter `title`s, then frontmatter aliases (when enabled),
 * then learned aliases (when enabled, roadmap H1), then section terms
 * (when enabled, roadmap H2). Order encodes
 * precedence for the prepared index's first-claimant-wins resolution:
 * an exact file name always beats another note's alias, and a learned
 * surface (inferred) always loses to an authored one (frontmatter).
 */
export function buildTitleTerms(
  entries: readonly NoteIndexEntry[],
  includeAliases: boolean,
  includeLearnedAliases = false,
  includeSections = false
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
  if (includeLearnedAliases) {
    for (const entry of entries) {
      for (const alias of entry.learnedAliases ?? []) {
        const trimmed = alias.trim();
        if (trimmed !== '') {
          // Owner identity (judge R1 F2/D6): the surface was taught by
          // links to THIS copy; resolution must not wander to a
          // same-basename sibling.
          terms.push({
            term: trimmed,
            title: entry.title,
            ownerPath: entry.path,
          });
        }
      }
    }
  }
  if (includeSections) {
    // Section terms last (roadmap H2): a heading spelling loses to
    // every whole-note term claiming the same surface. Uniqueness
    // across notes is enforced in the prepared index, not here. The
    // owning copy travels with the term: a heading exists only in
    // its own note, so same-folder title resolution must never
    // retarget it to a duplicate-basename sibling (judge R1 F2).
    for (const entry of entries) {
      for (const heading of entry.headings ?? []) {
        terms.push({
          term: heading,
          title: entry.title,
          section: heading,
          ownerPath: entry.path,
        });
      }
    }
  }
  return terms;
}

/**
 * The single settings→matcher-options derivation (untangle U-07):
 * index preparation and per-note matching previously hand-picked
 * overlapping field subsets at three sites; both now consume this.
 * `selfTitle` stays per-note and is spread in at the call site.
 */
export function matcherOptionsFromSettings(settings: AutoLinkerSettings): {
  readonly prepare: PrepareIndexOptions;
  readonly match: MatchOptions;
} {
  return {
    prepare: {
      ignoreAccents: settings.ignoreAccents,
      minimumTitleLength: settings.minimumTitleLength,
      ignoredTitles: settings.ignoredTitles,
      linkType: settings.linkType,
    },
    match: {
      ignoreAccents: settings.ignoreAccents,
      skipSelfReferences: settings.skipSelfReferences,
      skipHeadings: settings.skipHeadings,
      linkType: settings.linkType,
    },
  };
}

/**
 * Compiles the reusable index for a whole command run from the entries
 * and settings (minimum length, ignored titles applied here, once).
 */
export function prepareIndexForEntries(
  entries: readonly NoteIndexEntry[],
  settings: AutoLinkerSettings
): PreparedTitleIndex {
  return prepareTitleIndex(
    buildTitleTerms(
      entries,
      settings.includeAliases,
      settings.includeLearnedAliases,
      settings.includeSectionLinks
    ),
    matcherOptionsFromSettings(settings).prepare
  );
}

/**
 * Resolved paths of entries the body ALREADY links to (roadmap S1,
 * judge R1 D1-D3): with `firstOccurrenceOnly`, an existing link
 * counts as the first occurrence FOR THAT TARGET ENTRY, so plain
 * mentions resolving to the same entry stay plain - while a link
 * to a different duplicate-basename copy does not suppress them.
 *
 * Targets resolve the way Obsidian would: folder-qualified targets
 * match by path (extension/fragment stripped, markdown targets
 * percent-decoded); bare targets prefer a same-folder title copy,
 * then any title/alias surface (frontmatter or learned) of an
 * entry. Angle-bracket markdown destinations count; unencoded
 * space targets are not valid links and never partially capture.
 * Matches inside code/math/comment ranges are ignored - a link
 * shown in a code sample teaches nothing (range heads are matched
 * after trimming, so indented fences count as fences).
 */
function existingLinkedEntryPaths(
  body: string,
  ignoreAccents: boolean,
  entries: readonly NoteIndexEntry[],
  entriesByTitle: ReadonlyMap<string, readonly NoteIndexEntry[]>,
  sourcePath: string | undefined
): Set<string> {
  const excludedRanges = computeProtectedRanges(body).filter((range) => {
    const head = body.slice(range.start, range.start + 24).trimStart();
    return (
      head.startsWith('`') ||
      head.startsWith('~~~') ||
      head.startsWith('$') ||
      head.startsWith('<!--')
    );
  });
  const inExcluded = (position: number): boolean =>
    excludedRanges.some(
      (range) => position >= range.start && position < range.end
    );
  const byPathNoExt = new Map<string, string>();
  const byPathNoExtLower = new Map<string, string>();
  const surfaceToPath = new Map<string, string>();
  for (const entry of entries) {
    const noExt = entry.path.replace(/\.md$/iu, '');
    byPathNoExt.set(noExt, entry.path);
    const lower = noExt.toLowerCase();
    if (!byPathNoExtLower.has(lower)) {
      byPathNoExtLower.set(lower, entry.path);
    }
    const surfaces = [
      entry.title,
      entry.frontmatterTitle ?? '',
      ...(entry.aliases ?? []),
      ...(entry.learnedAliases ?? []),
    ];
    for (const surface of surfaces) {
      const trimmed = surface.trim();
      if (trimmed === '') {
        continue;
      }
      const key = termKey(trimmed, ignoreAccents);
      if (!surfaceToPath.has(key)) {
        surfaceToPath.set(key, entry.path);
      }
    }
  }
  const sourceFolder =
    sourcePath === undefined ? undefined : folderOf(sourcePath);
  const resolveTarget = (rawTarget: string): string | undefined => {
    const withoutFragment = rawTarget.split(/[#^]/u)[0] ?? rawTarget;
    let decoded = withoutFragment.trim();
    try {
      decoded = decodeURIComponent(withoutFragment.trim());
    } catch {
      // Malformed percent-escapes: keep the raw spelling.
    }
    if (decoded === '') {
      return undefined;
    }
    const noExt = decoded.replace(/\.md$/iu, '');
    if (noExt.includes('/')) {
      return (
        byPathNoExt.get(noExt) ?? byPathNoExtLower.get(noExt.toLowerCase())
      );
    }
    const group = entriesByTitle.get(noExt);
    if (group !== undefined && group.length > 0) {
      if (sourceFolder !== undefined && group.length > 1) {
        const sameFolder = group.find(
          (entry) => folderOf(entry.path) === sourceFolder
        );
        if (sameFolder !== undefined) {
          return sameFolder.path;
        }
      }
      return group[0]?.path;
    }
    return surfaceToPath.get(termKey(noExt, ignoreAccents));
  };
  const paths = new Set<string>();
  const addTarget = (rawTarget: string): void => {
    const resolved = resolveTarget(rawTarget);
    if (resolved !== undefined) {
      paths.add(resolved);
    }
  };
  for (const match of body.matchAll(/\[\[([^\]\n]+)\]\]/gu)) {
    if (!inExcluded(match.index)) {
      addTarget((match[1] ?? '').split('|')[0] ?? '');
    }
  }
  for (const match of body.matchAll(
    /!?\[[^\]\n]*\]\((<[^>\n]+>|[^\s]+)(?:\s+["'][^"']*["'])?\)/gu
  )) {
    if (!inExcluded(match.index)) {
      const raw = match[1] ?? '';
      addTarget(
        raw.startsWith('<') && raw.endsWith('>') ? raw.slice(1, -1) : raw
      );
    }
  }
  return paths;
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
    ...matcherOptionsFromSettings(args.settings).match,
    selfTitle: args.selfTitle,
  });

  // Title→path resolution, shared by the first-occurrence filter and
  // the rebuild loop: a candidate living in the source note's own
  // folder wins (mirroring Obsidian's link resolution), otherwise the
  // first entry in path order wins - entries arrive pre-sorted by
  // path, so resolution stays deterministic either way. The grouping
  // arrives prebuilt from the run bundle (PERF-2); single-note
  // callers build it here once for this note.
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
  // Owner identity wins over title-group resolution (judge R1 F2):
  // a section/learned term authored by one copy must land on that
  // copy even when a same-folder sibling shares the basename.
  // Orphan prepared indexes (owner not among entries) fall back to
  // ordinary title resolution.
  const resolveMatchPath = (match: TitleMatch): string | undefined => {
    if (match.ownerPath !== undefined) {
      const ownerGroup = entriesByTitle.get(match.title);
      if (
        ownerGroup?.some((entry) => entry.path === match.ownerPath) === true
      ) {
        return match.ownerPath;
      }
    }
    return resolvePath(match.title);
  };

  if (args.onlyTitles !== undefined) {
    const wanted = args.onlyTitles;
    matches = matches.filter((match) => wanted.has(match.title));
  }
  if (args.onlySurfaces !== undefined) {
    const wanted = args.onlySurfaces;
    const ignoreAccents = args.settings.ignoreAccents;
    matches = matches.filter((match) =>
      wanted.has(surfaceKey(match.title, match.matchedText, ignoreAccents))
    );
  }
  if (args.settings.firstOccurrenceOnly) {
    // An existing link counts as the first occurrence FOR ITS TARGET
    // ENTRY (S1, judge R1 D3): plain mentions stay plain once the
    // note already links to the resolved entry - a link to a
    // different duplicate-basename copy does not suppress them.
    // Orphan matches (no entry) fall back to per-title counting.
    const alreadyLinked = existingLinkedEntryPaths(
      body,
      args.settings.ignoreAccents,
      args.entries,
      entriesByTitle,
      args.sourcePath
    );
    const seenTargets = new Set<string>();
    matches = matches.filter((match) => {
      const targetPath = resolveMatchPath(match);
      const key = targetPath ?? `title:${match.title}`;
      if (
        seenTargets.has(key) ||
        (targetPath !== undefined && alreadyLinked.has(targetPath))
      ) {
        return false;
      }
      seenTargets.add(key);
      return true;
    });
  }
  if (matches.length === 0) {
    return unchanged;
  }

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
    readonly section?: string | undefined;
  }> = [];
  for (const match of matches) {
    const entryPath = resolveMatchPath(match);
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
      ...(match.section === undefined ? {} : { section: match.section }),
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
      ...(match.section === undefined ? {} : { section: match.section }),
    })),
    optedOut: false,
  };
}
