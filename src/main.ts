/**
 * Plugin entry point.
 *
 * Responsibilities are deliberately thin: load/validate settings, register
 * two commands and the settings tab. All matching logic lives in pure
 * modules under `lib/` and is unit-tested without mocks.
 */

import { MarkdownView, Notice, Plugin, TFile, parseLinktext } from 'obsidian';
import {
  cloneSettings,
  createExcludedFolderPredicate,
  normalizePluginSettings,
  type AutoLinkerSettings,
} from './types';
import {
  duplicateTitlesOf,
  groupEntriesByTitle,
  prepareIndexForEntries,
  processNoteContent,
  type NoteIndexEntry,
  type ProcessNoteArgs,
  type ProcessedMatchDetail,
  type ProcessNoteResult,
} from './lib/auto-linker';
import {
  SNAPSHOT_MAX_BYTES,
  captureSnapshotContent,
  createSnapshotCollector,
  discardSnapshotContent,
  snapshotTruncationNote,
  type SnapshotCollector,
} from './lib/snapshot';
import { isAutoLinkOptOutValue } from './lib/opt-out';
import {
  harvestLearnedAliases,
  learnedAliasProposals,
  learnedAliasesByPath,
  type LearnedAlias,
  type LearnedAliasRecord,
} from './lib/learned-aliases';
import { surfaceKey, termKey, type PreparedTitleIndex } from './lib/matcher';
import { parseNoteFrontmatter } from './lib/note-metadata';
import {
  ActiveNotePreviewModal,
  ProposeLearnedAliasesModal,
  UndoConfirmModal,
  VaultConfirmModal,
  VaultPreviewModal,
  type VaultPreviewRow,
} from './ui/modals';
import type { LearnedAliasProposal } from './lib/learned-aliases';
import { AutoLinkerSettingTab } from './settings';

/** How to stop a long run, stated in every progress message (UX-05). */
const CANCEL_HINT = ' (Click this notice or press Esc to stop.)';

/** Everything one command run needs, frozen at run start. */
interface IndexBundle {
  readonly entries: readonly NoteIndexEntry[];
  /** Title → entries grouping, built once per run (PERF-2). */
  readonly entriesByTitle: ReadonlyMap<string, readonly NoteIndexEntry[]>;
  readonly prepared: PreparedTitleIndex;
  /** Settings snapshot: mid-run setting changes must not desync matching. */
  readonly settings: AutoLinkerSettings;
  /** Host markdown-target resolver, bound once per bundle (U-13). */
  readonly markdownTargetFor: (
    entryPath: string,
    sourcePath: string | undefined
  ) => string | undefined;
  /** Titles owned by more than one entry (duplicate basenames). */
  readonly duplicateTitles: readonly string[];
  /**
   * Selection keys of this run's learned surfaces (H1), used to report
   * how many created links came from learned aliases. Empty when the
   * learned-alias toggle is off.
   */
  readonly learnedSurfaceKeys: ReadonlySet<string>;
  /**
   * Eligible notes whose metadata-cache link list was unavailable at
   * harvest time (recently created/renamed): their existing links
   * could not teach aliases this run.
   */
  readonly unindexedCount: number;
  /**
   * This run's harvested learned aliases (O-3 proposer input),
   * independent of the linking toggle: harvesting is cache reads
   * only, attaching to entries is what the toggle gates.
   */
  readonly learnedAliases: readonly LearnedAlias[];
}

/**
 * Better Auto Linker plugin.
 *
 * Turns plain-text mentions of note titles into links inside the active
 * note or across the whole vault, never touching code blocks, existing
 * links, math spans or frontmatter.
 */
export default class BetterAutoLinkerPlugin extends Plugin {
  /** Validated settings - always a complete object, never partial data. */
  override settings = normalizePluginSettings(undefined);
  /**
   * Pre-run contents of the notes changed by the last applying run,
   * keyed by vault path. Session-scoped by design: it powers the
   * "Undo last auto-link run" command and is dropped on plugin unload.
   */
  /**
   * The last run's collector (contents + truncation flag in ONE object,
   * untangle U-12: previously two parallel fields the entry had to keep
   * in sync by hand).
   */
  private lastRunSnapshot: SnapshotCollector | null = null;
  /** Re-entrancy guard: at most one applying/scan run at a time. */
  private activeRun = false;
  /**
   * Exclusion predicate cached by settings-array identity (S-03):
   * normalization runs once per settings snapshot, not per file.
   */
  private excludedPredicateCache: {
    readonly source: readonly string[];
    readonly test: (path: string) => boolean;
  } | null = null;

  override async onload(): Promise<void> {
    this.settings = normalizePluginSettings(await this.loadData());

    this.addCommand({
      id: 'auto-link-active-note',
      name: 'Auto-link active note',
      callback: () => {
        void this.runActiveNote();
      },
    });

    this.addCommand({
      id: 'auto-link-vault',
      name: 'Auto-link entire vault…',
      callback: () => {
        void this.openVaultCommand();
      },
    });

    this.addCommand({
      id: 'undo-last-auto-link-run',
      name: 'Undo last auto-link run',
      callback: () => {
        this.openUndoConfirmation();
      },
    });

    this.addCommand({
      id: 'propose-learned-aliases',
      name: 'Propose learned aliases…',
      callback: () => {
        void this.runProposeLearnedAliases();
      },
    });

    this.addSettingTab(new AutoLinkerSettingTab(this.app, this));
  }

  /**
   * Persist current settings to `data.json`.
   * Called by the settings tab after every validated change.
   */
  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }

  /**
   * Whether a vault path lives under one of the excluded folders.
   * Segment-boundary matching (see `createExcludedFolderPredicate`):
   * excluding `Archive` never excludes `Archive2/…`.
   */
  private isExcluded(path: string): boolean {
    const folders = this.settings.excludedFolders;
    if (this.excludedPredicateCache?.source !== folders) {
      this.excludedPredicateCache = {
        source: folders,
        test: createExcludedFolderPredicate(folders),
      };
    }
    return this.excludedPredicateCache.test(path);
  }

  /**
   * Authoritative opt-out from Obsidian's parsed frontmatter (S-05):
   * quoted keys, flow mappings and duplicate keys are read by the YAML
   * parser here even where the pure text parser cannot see them. The
   * pipeline unions this with the parser — either source opts out.
   */
  private frontmatterOptOut(file: TFile): boolean {
    const frontmatter = this.app.metadataCache.getFileCache(file)?.frontmatter;
    return isAutoLinkOptOutValue(frontmatter?.['better-auto-linker']);
  }

  /**
   * Builds the title index used for matching, enriched with frontmatter
   * aliases and the frontmatter `title` property from the metadata
   * cache. Sorted by path so duplicate basenames resolve
   * deterministically (shallowest alphabetical path wins, after the
   * same-folder preference in the matcher pipeline).
   */
  private buildIndex(): {
    readonly entries: NoteIndexEntry[];
    readonly learnedSurfaceKeys: ReadonlySet<string>;
    readonly unindexedCount: number;
    readonly learnedAliases: LearnedAlias[];
  } {
    const files = this.app.vault
      .getMarkdownFiles()
      .filter((file) => !this.isExcluded(file.path))
      .sort((a, b) => a.path.localeCompare(b.path));
    let entries: NoteIndexEntry[] = files.map((file) => {
      const cache = this.app.metadataCache.getFileCache(file);
      const { aliases, frontmatterTitle } = parseNoteFrontmatter(
        cache?.frontmatter
      );
      return {
        title: file.basename,
        path: file.path,
        aliases,
        frontmatterTitle,
        headings: cache?.headings?.map((heading) => heading.heading),
      };
    });
    // Learned-alias harvest (H1): existing links in eligible notes
    // teach display surfaces. Destination resolution goes through the
    // metadata cache (never a raw text scan), and only destinations
    // that are themselves eligible entries may teach - an excluded
    // note's vocabulary must not leak into linking elsewhere.
    const entryPaths = new Set(entries.map((entry) => entry.path));
    const records: LearnedAliasRecord[] = [];
    let unindexedCount = 0;
    for (const file of files) {
      const cache = this.app.metadataCache.getFileCache(file);
      const links = cache?.links;
      // Fully indexed = links AND headings present (judge R1 D15):
      // a cache without headings silently contributes no section
      // terms, which the facts must count just like missing links.
      if (links === undefined || cache?.headings === undefined) {
        unindexedCount += 1;
      }
      if (links === undefined) {
        continue;
      }
      for (const link of links) {
        const parsed = parseLinktext(link.link);
        const dest = this.app.metadataCache.getFirstLinkpathDest(
          parsed.path,
          file.path
        );
        if (dest === null || !entryPaths.has(dest.path)) {
          continue;
        }
        records.push({
          displayText: link.displayText,
          sourcePath: file.path,
          resolvedTitle: dest.basename,
          resolvedPath: dest.path,
          subpath: parsed.subpath,
        });
      }
    }
    const learned = harvestLearnedAliases(records, this.settings.ignoreAccents);
    // Harvesting always runs (cache reads only; the O-3 proposer
    // consumes it regardless of the linking toggle), but surfaces
    // attach to entries - and thus to matching - only when enabled.
    if (this.settings.includeLearnedAliases && learned.length > 0) {
      const byPath = learnedAliasesByPath(learned);
      entries = entries.map((entry) => {
        const surfaces = byPath.get(entry.path);
        return surfaces === undefined
          ? entry
          : { ...entry, learnedAliases: surfaces };
      });
    }
    // Learned-link fact keys (judge R1 D7): only surfaces that can
    // actually PRODUCE a learned link count - toggle on, and the
    // surface is not already authored for that title (an fm alias
    // with the same spelling produces the link, not the harvest).
    const learnedSurfaceKeys = new Set<string>();
    if (this.settings.includeLearnedAliases) {
      const ignoreAccents = this.settings.ignoreAccents;
      const authoredByTitle = new Map<string, Set<string>>();
      for (const entry of entries) {
        const keys = new Set<string>([termKey(entry.title, ignoreAccents)]);
        const fmTitle = entry.frontmatterTitle?.trim();
        if (fmTitle !== undefined && fmTitle !== '') {
          keys.add(termKey(fmTitle, ignoreAccents));
        }
        for (const alias of entry.aliases ?? []) {
          if (alias.trim() !== '') {
            keys.add(termKey(alias.trim(), ignoreAccents));
          }
        }
        authoredByTitle.set(entry.title, keys);
      }
      for (const alias of learned) {
        if (
          authoredByTitle
            .get(alias.title)
            ?.has(termKey(alias.term, ignoreAccents)) === true
        ) {
          continue;
        }
        learnedSurfaceKeys.add(
          surfaceKey(alias.title, alias.term, ignoreAccents)
        );
      }
    }
    return {
      entries,
      learnedSurfaceKeys,
      unindexedCount,
      learnedAliases: learned,
    };
  }

  /** Builds entries + compiled index once for a whole command run. */
  private buildBundle(): IndexBundle {
    const { entries, learnedSurfaceKeys, unindexedCount, learnedAliases } =
      this.buildIndex();
    return {
      entries,
      entriesByTitle: groupEntriesByTitle(entries),
      prepared: prepareIndexForEntries(entries, this.settings),
      settings: cloneSettings(this.settings),
      markdownTargetFor: (entryPath, sourcePath) =>
        this.markdownTargetFor(entryPath, sourcePath),
      duplicateTitles: duplicateTitlesOf(entries),
      learnedSurfaceKeys,
      unindexedCount,
      learnedAliases,
    };
  }

  /** How many of a result's links came from learned surfaces (H1 facts). */
  private countLearnedLinks(
    details: readonly ProcessedMatchDetail[],
    bundle: IndexBundle
  ): number {
    if (bundle.learnedSurfaceKeys.size === 0) {
      return 0;
    }
    const ignoreAccents = bundle.settings.ignoreAccents;
    return details.filter((detail) =>
      bundle.learnedSurfaceKeys.has(
        surfaceKey(detail.title, detail.matchedText, ignoreAccents)
      )
    ).length;
  }

  /**
   * Resolves a vault path to its file without `Vault.getFileByPath`
   * (only available since Obsidian 1.5.7, beyond our 1.4.0 floor):
   * `getAbstractFileByPath` (0.11.11+) plus an `instanceof` narrowing
   * gives the same result on every supported version.
   */
  private findFile(path: string): TFile | null {
    const abstract = this.app.vault.getAbstractFileByPath(path);
    return abstract instanceof TFile ? abstract : null;
  }

  /**
   * Markdown target resolver honoring the vault's own shortest/relative/
   * absolute preference (via `fileToLinktext`), instead of always
   * emitting the full vault-relative path.
   */
  private markdownTargetFor(
    entryPath: string,
    sourcePath: string | undefined
  ): string | undefined {
    const file = this.findFile(entryPath);
    if (file === null) {
      return undefined;
    }
    return this.app.metadataCache.fileToLinktext(file, sourcePath ?? '', false);
  }

  /** Begins a run if none is active; notices and returns false otherwise. */
  private tryBeginRun(): boolean {
    if (this.activeRun) {
      new Notice('An auto-link run is already in progress.');
      return false;
    }
    this.activeRun = true;
    return true;
  }

  private endRun(): void {
    this.activeRun = false;
  }

  /**
   * One run-lock acquisition shared by every command entry (U-02/
   * DRY-05): bodies run inside the guard or not at all; returns
   * `undefined` when another run is already active (already noticed).
   */
  private async withRunGuard<T>(run: () => Promise<T>): Promise<T | undefined> {
    if (!this.tryBeginRun()) {
      return undefined;
    }
    try {
      return await run();
    } finally {
      this.endRun();
    }
  }

  /**
   * Shared per-note argument object for scan and apply (U-13): the IO
   * shells differ (vault.process + snapshot capture vs cachedRead),
   * the matching inputs never do.
   */
  private noteArgs(
    file: TFile,
    bundle: IndexBundle,
    content: string,
    onlySurfaces?: ReadonlySet<string>
  ): ProcessNoteArgs {
    return {
      content,
      entries: bundle.entries,
      entriesByTitle: bundle.entriesByTitle,
      preparedIndex: bundle.prepared,
      settings: bundle.settings,
      selfTitle: file.basename,
      sourcePath: file.path,
      frontmatterOptOut: this.frontmatterOptOut(file),
      onlySurfaces,
      markdownTargetFor: bundle.markdownTargetFor,
    };
  }

  /**
   * Atomically rewrites one note through {@link Vault.process} using the
   * index bundle built once per command run (rebuilding it per file made
   * vault runs quadratic). Matching always re-runs here on the current
   * bytes, so a stale preview can never corrupt newer edits. When a
   * snapshot collector is given, the pre-run content of every changed
   * note is captured for undo. Returns the result, or `null` on failure.
   */
  private async processFile(
    file: TFile,
    bundle: IndexBundle,
    options?: {
      readonly snapshot?: SnapshotCollector | undefined;
      readonly onlySurfaces?: ReadonlySet<string> | undefined;
    }
  ): Promise<ProcessNoteResult | null> {
    try {
      let result: ProcessNoteResult | null = null;
      await this.app.vault.process(file, (data: string): string => {
        result = processNoteContent(
          this.noteArgs(file, bundle, data, options?.onlySurfaces)
        );
        const processed: ProcessNoteResult = result;
        if (processed.changed && options?.snapshot !== undefined) {
          captureSnapshotContent(options.snapshot, file.path, data);
        }
        return processed.content;
      });
      return result;
    } catch (error) {
      // The write failed after the callback captured a snapshot entry:
      // drop it so undo never "restores" a file this run never changed.
      if (options?.snapshot !== undefined) {
        discardSnapshotContent(options.snapshot, file.path);
      }
      console.error(
        `[better-auto-linker] Failed to process ${file.path}:`,
        error
      );
      return null;
    }
  }

  /**
   * Dry-run processing of one note (nothing written): reads through the
   * cache and reports what an apply would change. `null` on read failure.
   */
  private async scanNote(
    file: TFile,
    bundle: IndexBundle
  ): Promise<ProcessNoteResult | null> {
    try {
      const content = await this.app.vault.cachedRead(file);
      return processNoteContent(this.noteArgs(file, bundle, content));
    } catch (error) {
      console.error(`[better-auto-linker] Failed to scan ${file.path}:`, error);
      return null;
    }
  }

  /**
   * Promotes a finished run's snapshot to undoable state. Returns whether
   * an undo snapshot was stored (drives the "Undo…" hint in summaries).
   */
  private storeSnapshot(collector: SnapshotCollector): boolean {
    if (collector.contents.size === 0) {
      // A run that changed nothing must not destroy the previous run's
      // undo state - the snapshot always describes the last CHANGING run.
      return false;
    }
    this.lastRunSnapshot = collector;
    return true;
  }

  /**
   * Wires click-to-cancel onto a sticky progress notice. Listens on the
   * OUTERMOST notice element: `noticeEl` is deprecated and points at the
   * inner message element on current Obsidian, so a click on the visible
   * notice box does not reach a handler attached there (proven in the
   * headless runtime capture, 2026-12-14). `containerEl` (1.8.7+) wraps
   * the message element and receives bubbled clicks from both. The
   * `unknown` hop keeps the runtime guard honest on builds older than
   * 1.8.7 even though current types declare both properties present.
   */
  private watchNoticeCancel(notice: Notice): {
    readonly state: { cancelled: boolean };
    readonly detach: () => void;
  } {
    const state = { cancelled: false };
    const requestCancel = (): void => {
      state.cancelled = true;
    };
    // Keyboard path (UX-05): Esc cancels the running scan/apply/undo
    // between files. Runs hold the run lock with no modal open, so Esc
    // cannot collide with a dialog dismissal; detach removes this.
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        requestCancel();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    const asElement = (value: unknown): HTMLElement | undefined =>
      value instanceof HTMLElement ? value : undefined;
    const targets = new Set<HTMLElement>();
    for (const candidate of [notice.containerEl, notice.noticeEl]) {
      const element = asElement(candidate);
      if (element !== undefined) {
        targets.add(element);
      }
    }
    for (const target of targets) {
      target.addEventListener('click', requestCancel);
    }
    return {
      state,
      detach: (): void => {
        document.removeEventListener('keydown', onKeyDown);
        for (const target of targets) {
          target.removeEventListener('click', requestCancel);
        }
      },
    };
  }

  /** Command handler: process the currently open markdown note. */
  private async runActiveNote(): Promise<void> {
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    const activeFile = view?.file;
    if (activeFile === null || activeFile === undefined) {
      new Notice('Open a note first.');
      return;
    }
    if (this.isExcluded(activeFile.path)) {
      new Notice('This note is in an excluded folder.');
      return;
    }

    const bundle = this.buildBundle();
    const dry = await this.scanNote(activeFile, bundle);
    if (dry === null) {
      new Notice('Auto Linker failed to read this note.');
      return;
    }
    if (dry.optedOut) {
      new Notice(
        'This note opts out via frontmatter (better-auto-linker: off).'
      );
      return;
    }
    if (!dry.changed) {
      new Notice('No new links found.');
      return;
    }
    if (!this.settings.previewBeforeApply) {
      await this.applyActiveNote(activeFile, bundle, undefined);
      return;
    }
    new ActiveNotePreviewModal(
      this.app,
      dry.details,
      bundle.settings,
      bundle.duplicateTitles,
      bundle.prepared.ambiguousTerms,
      dry.content.length * 2 > SNAPSHOT_MAX_BYTES,
      this.countLearnedLinks(dry.details, bundle),
      bundle.prepared.ambiguousSectionCount,
      (selected) => {
        void this.applyActiveNote(activeFile, bundle, selected);
      }
    ).open();
  }

  /** Applies an active-note run (with optional per-surface selection). */
  private async applyActiveNote(
    file: TFile,
    bundle: IndexBundle,
    onlySurfaces: ReadonlySet<string> | undefined
  ): Promise<void> {
    await this.withRunGuard(async (): Promise<void> => {
      const collector = createSnapshotCollector();
      const result = await this.processFile(file, bundle, {
        snapshot: collector,
        onlySurfaces,
      });
      if (result === null) {
        new Notice('Auto Linker failed to read this note.');
        return;
      }
      if (!result.changed) {
        new Notice('No new links found.');
        return;
      }
      const stored = this.storeSnapshot(collector);
      new Notice(
        `${result.linksCreated} link(s) created.` +
          (stored ? ' Use "Undo last auto-link run" to revert.' : '') +
          snapshotTruncationNote(collector, 'note')
      );
    });
  }

  /**
   * Learned-alias proposer command (O-3): surfaces the harvest found
   * that are not authored anywhere yet, and - only for items the user
   * explicitly keeps checked - appends them to the target notes'
   * frontmatter `aliases`. This is the one command that writes
   * frontmatter (bucket-D persisted data): every write is per-item
   * confirmed in the modal, deduped against what is already there,
   * and failures are named instead of swallowed. Surfaces whose
   * title is a duplicate basename are excluded: the harvest knows
   * the basename, not which copy the alias belongs to.
   */
  private async runProposeLearnedAliases(): Promise<void> {
    await this.withRunGuard(async (): Promise<void> => {
      const bundle = this.buildBundle();
      const duplicateTitleSet = new Set(bundle.duplicateTitles);
      const proposals = learnedAliasProposals(
        bundle.learnedAliases,
        bundle.entries,
        bundle.settings.ignoreAccents,
        bundle.settings.ignoredTitles
      ).filter((proposal) => {
        if (duplicateTitleSet.has(proposal.title)) {
          return false;
        }
        // Opt-out is absolute (judge R1 D4): a note carrying
        // `better-auto-linker: off` is never rewritten - not even
        // when a proposal row would otherwise be one click away.
        const entry = bundle.entriesByTitle.get(proposal.title)?.[0];
        const file = entry === undefined ? null : this.findFile(entry.path);
        return file === null || !this.frontmatterOptOut(file);
      });
      if (proposals.length === 0) {
        new Notice('No new learned aliases to propose.');
        return;
      }
      new ProposeLearnedAliasesModal(this.app, proposals, (selected) => {
        void this.withRunGuard(async (): Promise<void> => {
          await this.applyLearnedAliasProposals(selected, bundle);
        });
      }).open();
    });
  }

  /** Writes confirmed proposals into frontmatter, grouped by note. */
  private async applyLearnedAliasProposals(
    selected: readonly LearnedAliasProposal[],
    bundle: IndexBundle
  ): Promise<void> {
    const termsByTitle = new Map<string, string[]>();
    for (const proposal of selected) {
      const terms = termsByTitle.get(proposal.title) ?? [];
      terms.push(proposal.term);
      termsByTitle.set(proposal.title, terms);
    }
    let addedAliases = 0;
    let touchedNotes = 0;
    const failedPaths: string[] = [];
    for (const [title, terms] of termsByTitle) {
      const entry = bundle.entriesByTitle.get(title)?.[0];
      const file = entry === undefined ? null : this.findFile(entry.path);
      // Re-checked at apply time (judge R1 D4): the note may have
      // gained its opt-out while the modal was open.
      if (file === null || this.frontmatterOptOut(file)) {
        failedPaths.push(entry?.path ?? title);
        continue;
      }
      try {
        let addedHere = 0;
        const writeState = { optedOutAtWrite: false };
        await this.app.fileManager.processFrontMatter(
          file,
          (frontmatter: Record<string, unknown>) => {
            // Authoritative re-check inside the write callback
            // (security re-audit R2-03): the cache-based check before
            // opening the modal can stale; the object being written
            // is read here, at write time. An opt-out that landed
            // while the modal was open aborts this note's write.
            if (isAutoLinkOptOutValue(frontmatter['better-auto-linker'])) {
              writeState.optedOutAtWrite = true;
              return;
            }
            // Preserve every existing entry verbatim (judge R1 D5b,
            // re-audit R2-04): non-string YAML values in `aliases`
            // (numbers, nested values, even a scalar) are the user's
            // data, never silently dropped or clobbered by an append.
            // Dedupe compares string entries case-insensitively.
            const current: unknown = frontmatter['aliases'];
            const list: unknown[] =
              typeof current === 'string'
                ? [current]
                : Array.isArray(current)
                  ? [...(current as readonly unknown[])]
                  : current === undefined || current === null
                    ? []
                    : [current];
            for (const term of terms) {
              const already = list.some(
                (existing) =>
                  typeof existing === 'string' &&
                  existing.toLowerCase() === term.toLowerCase()
              );
              if (!already) {
                list.push(term);
                addedHere += 1;
              }
            }
            frontmatter['aliases'] = list;
          }
        );
        if (writeState.optedOutAtWrite) {
          failedPaths.push(file.path);
          continue;
        }
        // Counts reflect what the dedupe actually appended (D5),
        // not how many rows were checked in the modal.
        addedAliases += addedHere;
        if (addedHere > 0) {
          touchedNotes += 1;
        }
      } catch (error) {
        failedPaths.push(file.path);
        console.error(
          `[better-auto-linker] Failed to add aliases to ${file.path}:`,
          error
        );
      }
    }
    let summary = `Added ${addedAliases} learned alias(es) to ${touchedNotes} note(s).`;
    if (failedPaths.length > 0) {
      const firstFailed = failedPaths[0] ?? 'unknown note';
      summary +=
        ` ${failedPaths.length} note(s) failed ` +
        `(first: ${firstFailed}) — see console for the full list.`;
      new Notice(summary, 0);
      return;
    }
    new Notice(summary);
  }

  /**
   * Vault command entry: with previews enabled, dry-scan every eligible
   * note first and let the user pick which notes to rewrite; with
   * previews disabled, fall back to the plain confirmation dialog.
   */
  private async openVaultCommand(): Promise<void> {
    const allFiles = this.app.vault.getMarkdownFiles();
    const files = allFiles.filter((file) => !this.isExcluded(file.path));
    const excludedCount = allFiles.length - files.length;

    if (files.length === 0) {
      new Notice('No eligible notes found in the vault.');
      return;
    }

    const bundle = this.buildBundle();
    if (!this.settings.previewBeforeApply) {
      new VaultConfirmModal(this.app, files.length, excludedCount, () => {
        void this.runVaultApply(files, bundle);
      }).open();
      return;
    }

    const preview = await this.scanVault(files, bundle);
    if (preview === null) {
      return; // cancelled - scanVault already reported it
    }
    if (preview.rows.length === 0) {
      new Notice(
        `No new links found in ${files.length} eligible note(s).` +
          (excludedCount > 0
            ? ` ${excludedCount} excluded note(s) skipped.`
            : '') +
          (preview.optedOutCount > 0
            ? ` ${preview.optedOutCount} note(s) opt out via frontmatter.`
            : '')
      );
      return;
    }
    new VaultPreviewModal(
      this.app,
      preview.rows,
      {
        eligibleCount: files.length,
        excludedCount,
        optedOutCount: preview.optedOutCount,
        failedCount: preview.failedCount,
        ambiguousTerms: bundle.prepared.ambiguousTerms,
        duplicateTitles: bundle.duplicateTitles,
        snapshotMayTruncate: preview.snapshotEstimateBytes > SNAPSHOT_MAX_BYTES,
        learnedLinkCount: preview.learnedLinkCount,
        unindexedCount: bundle.unindexedCount,
        ambiguousSectionCount: bundle.prepared.ambiguousSectionCount,
      },
      (selectedFiles) => {
        void this.runVaultApply(selectedFiles, bundle);
      }
    ).open();
  }

  /**
   * Dry-scans eligible notes for the vault preview. Returns `null` when
   * the user cancelled the scan (a notice explains where it stopped).
   */
  private async scanVault(
    files: readonly TFile[],
    bundle: IndexBundle
  ): Promise<{
    readonly rows: VaultPreviewRow[];
    readonly optedOutCount: number;
    readonly failedCount: number;
    readonly snapshotEstimateBytes: number;
    readonly learnedLinkCount: number;
  } | null> {
    const preview = await this.withRunGuard(async () =>
      this.scanVaultUnlocked(files, bundle)
    );
    return preview ?? null;
  }

  private async scanVaultUnlocked(
    files: readonly TFile[],
    bundle: IndexBundle
  ): Promise<{
    readonly rows: VaultPreviewRow[];
    readonly optedOutCount: number;
    readonly failedCount: number;
    readonly snapshotEstimateBytes: number;
    readonly learnedLinkCount: number;
  } | null> {
    const progress = new Notice(`Scanning vault for preview…${CANCEL_HINT}`, 0);
    const watcher = this.watchNoticeCancel(progress);
    const rows: VaultPreviewRow[] = [];
    let optedOutCount = 0;
    let failedCount = 0;
    let scanned = 0;
    let snapshotEstimateBytes = 0;
    let learnedLinkCount = 0;
    try {
      for (const [index, file] of files.entries()) {
        if (watcher.state.cancelled) {
          break;
        }
        progress.setMessage(
          `Scanning vault for preview… (${index + 1}/${files.length})${CANCEL_HINT}`
        );
        scanned = index + 1;
        const result = await this.scanNote(file, bundle);
        if (result === null) {
          failedCount += 1;
        } else if (result.optedOut) {
          optedOutCount += 1;
        } else if (result.changed) {
          rows.push({
            file,
            linksCreated: result.linksCreated,
            // Section matches surface as Title#Heading in the row so
            // the vault preview never hides where a link would land
            // (UX-13).
            titles: [
              ...new Set(
                result.details.map((d) =>
                  d.section === undefined ? d.title : `${d.title}#${d.section}`
                )
              ),
            ],
          });
          // Undo-cap estimate (UX-06): the collector accounts
          // pre-run bytes at length*2; the scanned post-link content
          // slightly overestimates - the safe direction for a warning.
          snapshotEstimateBytes += result.content.length * 2;
          learnedLinkCount += this.countLearnedLinks(result.details, bundle);
        }
      }
    } finally {
      watcher.detach();
      progress.hide();
    }
    if (watcher.state.cancelled && scanned < files.length) {
      new Notice(
        `Preview scan stopped after ${scanned}/${files.length} note(s).` +
          ' Nothing was changed.'
      );
      return null;
    }
    return {
      rows,
      optedOutCount,
      failedCount,
      snapshotEstimateBytes,
      learnedLinkCount,
    };
  }

  /**
   * Applies a vault run sequentially with a progress notice, capturing
   * pre-run contents for undo. Clicking the progress notice cancels
   * between files; the summary reports where it stopped. Failed notes
   * are named (first one shown) instead of hiding behind the console.
   */
  private async runVaultApply(
    files: readonly TFile[],
    bundle: IndexBundle
  ): Promise<void> {
    if (files.length === 0) {
      new Notice('No notes selected — nothing applied.');
      return;
    }
    await this.withRunGuard(async (): Promise<void> => {
      await this.runVaultApplyUnlocked(files, bundle);
    });
  }

  private async runVaultApplyUnlocked(
    files: readonly TFile[],
    bundle: IndexBundle
  ): Promise<void> {
    const progress = new Notice(`Auto-linking vault…${CANCEL_HINT}`, 0);
    const watcher = this.watchNoticeCancel(progress);
    const collector = createSnapshotCollector();
    const failedPaths: string[] = [];
    let totalLinks = 0;
    let touchedNotes = 0;
    let processedNotes = 0;
    try {
      for (const [index, file] of files.entries()) {
        if (watcher.state.cancelled) {
          break;
        }
        progress.setMessage(
          `Auto-linking vault… (${index + 1}/${files.length})${CANCEL_HINT}`
        );
        const result = await this.processFile(file, bundle, {
          snapshot: collector,
        });
        processedNotes += 1;
        if (result === null) {
          failedPaths.push(file.path);
        } else if (result.changed) {
          touchedNotes += 1;
          totalLinks += result.linksCreated;
        }
      }
    } finally {
      watcher.detach();
      progress.hide();
    }

    const stored = this.storeSnapshot(collector);
    const stoppedPrefix =
      watcher.state.cancelled && processedNotes < files.length
        ? `Stopped after ${processedNotes}/${files.length} note(s). `
        : '';
    let summary =
      `${stoppedPrefix}Auto-linked ${totalLinks} occurrence(s) ` +
      `in ${touchedNotes} note(s).`;
    if (stored) {
      summary += ' Use "Undo last auto-link run" to revert.';
    }
    summary += snapshotTruncationNote(collector, 'run');
    if (failedPaths.length > 0) {
      const firstFailed = failedPaths[0] ?? 'unknown note';
      // Sticky (timeout 0): an error must persist at the point of failure,
      // not vanish with a timed toast. Full list stays in the console.
      new Notice(
        `${summary} ${failedPaths.length} note(s) failed ` +
          `(first: ${firstFailed}) — see console for the full list.`,
        0
      );
    } else {
      new Notice(summary);
    }
  }

  /** Opens the undo confirmation for the last applying run. */
  private openUndoConfirmation(): void {
    const snapshot = this.lastRunSnapshot;
    if (snapshot === null || snapshot.contents.size === 0) {
      new Notice(
        'Nothing to undo: no auto-link run has changed notes this session.'
      );
      return;
    }
    new UndoConfirmModal(
      this.app,
      snapshot.contents.size,
      snapshot.truncated,
      () => {
        void this.runUndo();
      }
    ).open();
  }

  /**
   * Restores every snapshotted note to its exact pre-run content through
   * {@link Vault.process}. Successfully restored notes leave the
   * snapshot; failures stay queued for a retry and are named.
   */
  private async runUndo(): Promise<void> {
    await this.withRunGuard(async (): Promise<void> => {
      await this.runUndoUnlocked();
    });
  }

  private async runUndoUnlocked(): Promise<void> {
    const snapshot = this.lastRunSnapshot;
    if (snapshot === null || snapshot.contents.size === 0) {
      return;
    }
    const progress = new Notice(`Undoing last auto-link run…${CANCEL_HINT}`, 0);
    const watcher = this.watchNoticeCancel(progress);
    const failedPaths: string[] = [];
    let restored = 0;
    const total = snapshot.contents.size;
    try {
      for (const [path, original] of [...snapshot.contents.entries()]) {
        if (watcher.state.cancelled) {
          break;
        }
        progress.setMessage(
          `Undoing last auto-link run… (${restored + failedPaths.length}/${total})${CANCEL_HINT}`
        );
        const file = this.findFile(path);
        if (file === null) {
          failedPaths.push(path);
          continue;
        }
        try {
          await this.app.vault.process(file, (): string => original);
          snapshot.contents.delete(path);
          restored += 1;
        } catch (error) {
          console.error(
            `[better-auto-linker] Failed to restore ${path}:`,
            error
          );
          failedPaths.push(path);
        }
      }
    } finally {
      watcher.detach();
      progress.hide();
    }
    if (snapshot.contents.size === 0) {
      this.lastRunSnapshot = null;
    }
    const stoppedPrefix =
      watcher.state.cancelled && snapshot.contents.size > 0
        ? `Stopped after ${restored}/${total} note(s). `
        : '';
    const summary = `${stoppedPrefix}Restored ${restored} note(s) to their pre-run state.`;
    if (failedPaths.length > 0) {
      const firstFailed = failedPaths[0] ?? 'unknown note';
      new Notice(
        `${summary} ${failedPaths.length} note(s) could not be restored ` +
          `(first: ${firstFailed}) — see console for the full list.`,
        0
      );
    } else {
      new Notice(summary);
    }
  }
}
