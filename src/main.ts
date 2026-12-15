/**
 * Plugin entry point.
 *
 * Responsibilities are deliberately thin: load/validate settings, register
 * two commands and the settings tab. All matching logic lives in pure
 * modules under `lib/` and is unit-tested without mocks.
 */

import { MarkdownView, Modal, Notice, Plugin, TFile } from 'obsidian';
import { type App } from 'obsidian';
import {
  createExcludedFolderPredicate,
  normalizePluginSettings,
  type AutoLinkerSettings,
} from './types';
import {
  captureSnapshotContent,
  createSnapshotCollector,
  discardSnapshotContent,
  isAutoLinkOptOutValue,
  prepareIndexForEntries,
  processNoteContent,
  type NoteIndexEntry,
  type ProcessNoteResult,
  type ProcessedMatchDetail,
  type SnapshotCollector,
} from './lib/auto-linker';
import type { PreparedTitleIndex } from './lib/matcher';
import { buildLink } from './lib/link-builder';
import { AutoLinkerSettingTab } from './settings';

/** Everything one command run needs, frozen at run start. */
interface IndexBundle {
  readonly entries: readonly NoteIndexEntry[];
  readonly prepared: PreparedTitleIndex;
  /** Settings snapshot: mid-run setting changes must not desync matching. */
  readonly settings: AutoLinkerSettings;
  /** Titles owned by more than one entry (duplicate basenames). */
  readonly duplicateTitles: readonly string[];
}

/** One changed note found by a dry-run vault scan. */
interface VaultPreviewRow {
  readonly file: TFile;
  readonly linksCreated: number;
  readonly titles: readonly string[];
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
  private lastRunSnapshot: Map<string, string> | null = null;
  /** Whether the stored snapshot was truncated by the size cap. */
  private lastRunSnapshotTruncated = false;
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
  private buildIndex(): NoteIndexEntry[] {
    return this.app.vault
      .getMarkdownFiles()
      .filter((file) => !this.isExcluded(file.path))
      .map((file) => {
        const frontmatter =
          this.app.metadataCache.getFileCache(file)?.frontmatter;
        const rawAliases: unknown = frontmatter?.['aliases'];
        const aliases = Array.isArray(rawAliases)
          ? rawAliases.filter(
              (alias): alias is string => typeof alias === 'string'
            )
          : typeof rawAliases === 'string'
            ? [rawAliases]
            : [];
        const fmTitle: unknown = frontmatter?.['title'];
        return {
          title: file.basename,
          path: file.path,
          aliases,
          frontmatterTitle: typeof fmTitle === 'string' ? fmTitle : undefined,
        };
      })
      .sort((a, b) => a.path.localeCompare(b.path));
  }

  /** Builds entries + compiled index once for a whole command run. */
  private buildBundle(): IndexBundle {
    const entries = this.buildIndex();
    const counts = new Map<string, number>();
    for (const entry of entries) {
      counts.set(entry.title, (counts.get(entry.title) ?? 0) + 1);
    }
    const duplicateTitles = [...counts.entries()]
      .filter(([, count]) => count > 1)
      .map(([title]) => title);
    return {
      entries,
      prepared: prepareIndexForEntries(entries, this.settings),
      settings: {
        ...this.settings,
        excludedFolders: [...this.settings.excludedFolders],
        ignoredTitles: [...this.settings.ignoredTitles],
      },
      duplicateTitles,
    };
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
      readonly onlyTitles?: ReadonlySet<string> | undefined;
    }
  ): Promise<ProcessNoteResult | null> {
    try {
      let result: ProcessNoteResult | null = null;
      await this.app.vault.process(file, (data: string): string => {
        result = processNoteContent({
          content: data,
          entries: bundle.entries,
          preparedIndex: bundle.prepared,
          settings: bundle.settings,
          selfTitle: file.basename,
          sourcePath: file.path,
          frontmatterOptOut: this.frontmatterOptOut(file),
          onlyTitles: options?.onlyTitles,
          markdownTargetFor: (entryPath, sourcePath) =>
            this.markdownTargetFor(entryPath, sourcePath),
        });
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
      return processNoteContent({
        content,
        entries: bundle.entries,
        preparedIndex: bundle.prepared,
        settings: bundle.settings,
        selfTitle: file.basename,
        sourcePath: file.path,
        frontmatterOptOut: this.frontmatterOptOut(file),
        markdownTargetFor: (entryPath, sourcePath) =>
          this.markdownTargetFor(entryPath, sourcePath),
      });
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
    this.lastRunSnapshot = collector.contents;
    this.lastRunSnapshotTruncated = collector.truncated;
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
      (selected) => {
        void this.applyActiveNote(activeFile, bundle, selected);
      }
    ).open();
  }

  /** Applies an active-note run (with optional per-title selection). */
  private async applyActiveNote(
    file: TFile,
    bundle: IndexBundle,
    onlyTitles: ReadonlySet<string> | undefined
  ): Promise<void> {
    if (!this.tryBeginRun()) {
      return;
    }
    try {
      const collector = createSnapshotCollector();
      const result = await this.processFile(file, bundle, {
        snapshot: collector,
        onlyTitles,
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
          (collector.truncated
            ? ' (Undo snapshot incomplete: note exceeded the size cap.)'
            : '')
      );
    } finally {
      this.endRun();
    }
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
  } | null> {
    if (!this.tryBeginRun()) {
      return null;
    }
    try {
      return await this.scanVaultUnlocked(files, bundle);
    } finally {
      this.endRun();
    }
  }

  private async scanVaultUnlocked(
    files: readonly TFile[],
    bundle: IndexBundle
  ): Promise<{
    readonly rows: VaultPreviewRow[];
    readonly optedOutCount: number;
    readonly failedCount: number;
  } | null> {
    const progress = new Notice('Scanning vault for preview…', 0);
    const watcher = this.watchNoticeCancel(progress);
    const rows: VaultPreviewRow[] = [];
    let optedOutCount = 0;
    let failedCount = 0;
    let scanned = 0;
    try {
      for (const [index, file] of files.entries()) {
        if (watcher.state.cancelled) {
          break;
        }
        progress.setMessage(
          `Scanning vault for preview… (${index + 1}/${files.length})`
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
            titles: [...new Set(result.details.map((d) => d.title))],
          });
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
    return { rows, optedOutCount, failedCount };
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
    if (!this.tryBeginRun()) {
      return;
    }
    try {
      await this.runVaultApplyUnlocked(files, bundle);
    } finally {
      this.endRun();
    }
  }

  private async runVaultApplyUnlocked(
    files: readonly TFile[],
    bundle: IndexBundle
  ): Promise<void> {
    const progress = new Notice('Auto-linking vault…', 0);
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
          `Auto-linking vault… (${index + 1}/${files.length})`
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
    if (collector.truncated) {
      summary += ' (Undo snapshot incomplete: run exceeded the size cap.)';
    }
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
    if (snapshot === null || snapshot.size === 0) {
      new Notice(
        'Nothing to undo: no auto-link run has changed notes this session.'
      );
      return;
    }
    new UndoConfirmModal(
      this.app,
      snapshot.size,
      this.lastRunSnapshotTruncated,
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
    if (!this.tryBeginRun()) {
      return;
    }
    try {
      await this.runUndoUnlocked();
    } finally {
      this.endRun();
    }
  }

  private async runUndoUnlocked(): Promise<void> {
    const snapshot = this.lastRunSnapshot;
    if (snapshot === null || snapshot.size === 0) {
      return;
    }
    const progress = new Notice('Undoing last auto-link run…', 0);
    const failedPaths: string[] = [];
    let restored = 0;
    const total = snapshot.size;
    try {
      for (const [path, original] of [...snapshot.entries()]) {
        progress.setMessage(
          `Undoing last auto-link run… (${restored + failedPaths.length}/${total})`
        );
        const file = this.findFile(path);
        if (file === null) {
          failedPaths.push(path);
          continue;
        }
        try {
          await this.app.vault.process(file, (): string => original);
          snapshot.delete(path);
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
      progress.hide();
    }
    if (snapshot.size === 0) {
      this.lastRunSnapshot = null;
      this.lastRunSnapshotTruncated = false;
    }
    const summary = `Restored ${restored} note(s) to their pre-run state.`;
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

/**
 * Simple confirm/cancel dialog guarding the destructive vault-wide run.
 * Button order is deliberate: Cancel is created first (and receives the
 * initial focus), so Enter can never trigger the destructive action by
 * default. Verified in the rendered audit capture (2026-12-14).
 */
class VaultConfirmModal extends Modal {
  constructor(
    app: App,
    private readonly noteCount: number,
    private readonly excludedCount: number,
    private readonly onConfirm: () => void
  ) {
    super(app);
  }

  override onOpen(): void {
    this.contentEl.createEl('h2', { text: 'Auto-link entire vault?' });
    this.contentEl.createEl('p', {
      text:
        `${this.noteCount} eligible notes will be scanned and matching ` +
        'titles converted into links. Code blocks, existing links and ' +
        'frontmatter are never touched.' +
        (this.excludedCount > 0
          ? ` ${this.excludedCount} note(s) in excluded folders will be skipped.`
          : ''),
    });
    this.contentEl.createEl('p', {
      text:
        'Files are rewritten on disk. Afterwards, the "Undo last ' +
        'auto-link run" command restores every changed note to its ' +
        'pre-run content (this session only) — a backup or version ' +
        'control still protects against much older mistakes.',
    });
    this.contentEl.createEl('p', {
      text: 'Tip: click the progress notice to stop the run early.',
    });

    const buttons = this.contentEl.createDiv();
    buttons.style.display = 'flex';
    buttons.style.justifyContent = 'flex-end';
    buttons.style.gap = '8px';

    const cancel = buttons.createEl('button', { text: 'Cancel' });
    cancel.addEventListener('click', () => {
      this.close();
    });

    const confirm = buttons.createEl('button', {
      text: 'Run auto-linker',
      cls: 'mod-cta',
    });
    confirm.addEventListener('click', () => {
      this.close();
      this.onConfirm();
    });
  }

  override onClose(): void {
    this.contentEl.empty();
  }
}

/**
 * Shared Cancel/Apply button row for preview modals. Cancel is created
 * first (initial focus), so Enter can never apply by default - the same
 * deliberate order as the vault confirmation dialog.
 */
function addCancelApplyButtons(
  container: HTMLElement,
  applyText: string,
  onApply: () => void,
  onCancel: () => void
): void {
  container.style.display = 'flex';
  container.style.justifyContent = 'flex-end';
  container.style.gap = '8px';
  const cancel = container.createEl('button', { text: 'Cancel' });
  cancel.addEventListener('click', () => {
    onCancel();
  });
  const apply = container.createEl('button', {
    text: applyText,
    cls: 'mod-cta',
  });
  apply.addEventListener('click', () => {
    onApply();
  });
}

/** Creates a checked checkbox input suitable for preview rows. */
function createCheckbox(): HTMLInputElement {
  const box = document.createElement('input');
  box.type = 'checkbox';
  box.checked = true;
  return box;
}

/** Scrollable selection list used by both preview modals. */
function createSelectionList(container: HTMLElement): HTMLDivElement {
  const list = container.createDiv();
  list.style.maxHeight = '300px';
  list.style.overflowY = 'auto';
  list.style.display = 'flex';
  list.style.flexDirection = 'column';
  list.style.gap = '4px';
  list.style.margin = '8px 0';
  return list;
}

/**
 * Preview for the active note: one checkbox per target title (all
 * checked), occurrence counts, and a sample of the text that would be
 * linked. Applying re-matches inside `vault.process` restricted to the
 * selected titles, so the preview can never write stale offsets.
 */
class ActiveNotePreviewModal extends Modal {
  private readonly groups: Array<{
    readonly title: string;
    readonly count: number;
    readonly sample: string;
    readonly example: string;
  }>;
  private readonly checkboxes: HTMLInputElement[] = [];
  private readonly duplicateTitles: ReadonlySet<string>;

  constructor(
    app: App,
    details: readonly ProcessedMatchDetail[],
    settings: AutoLinkerSettings,
    duplicateTitles: readonly string[],
    private readonly onApply: (selected: ReadonlySet<string>) => void
  ) {
    super(app);
    this.duplicateTitles = new Set(duplicateTitles);
    const byTitle = new Map<
      string,
      { count: number; sample: string; example: string }
    >();
    for (const detail of details) {
      const group = byTitle.get(detail.title);
      if (group === undefined) {
        // Render the example with the REAL configured syntax (and the
        // real resolved target for markdown/qualified wikilinks), never
        // a hardcoded [[Title]] that misrepresents the output.
        const example = buildLink(
          {
            start: 0,
            end: detail.matchedText.length,
            title: detail.title,
            matchedText: detail.matchedText,
          },
          detail.targetPath,
          settings,
          {
            qualifiedTarget: detail.qualifiedTarget,
            escapePipeForTable: detail.inTable,
          }
        );
        byTitle.set(detail.title, {
          count: 1,
          sample: detail.matchedText,
          example,
        });
      } else {
        byTitle.set(detail.title, {
          count: group.count + 1,
          sample: group.sample,
          example: group.example,
        });
      }
    }
    this.groups = [...byTitle.entries()].map(([title, group]) => ({
      title,
      count: group.count,
      sample: group.sample,
      example: group.example,
    }));
  }

  override onOpen(): void {
    this.contentEl.createEl('h2', { text: 'Create these links?' });
    this.contentEl.createEl('p', {
      text:
        'Untick anything you do not want linked in this note, then ' +
        'apply. Nothing has been changed yet.',
    });
    const duplicated = this.groups
      .map((group) => group.title)
      .filter((title) => this.duplicateTitles.has(title));
    if (duplicated.length > 0) {
      this.contentEl.createEl('p', {
        text:
          `“${duplicated.join('”, “')}” exist(s) in several folders; ` +
          "links point to the copy in this note's folder when possible, " +
          'otherwise the first by path order.',
      });
    }
    const list = createSelectionList(this.contentEl);
    for (const group of this.groups) {
      const row = list.createDiv();
      row.style.display = 'flex';
      row.style.alignItems = 'center';
      row.style.gap = '8px';
      const box = createCheckbox();
      this.checkboxes.push(box);
      row.appendChild(box);
      const label =
        `"${group.sample}" → ${group.example}` +
        ` (${group.count} occurrence(s))`;
      row.createSpan({ text: label });
    }
    const buttons = this.contentEl.createDiv();
    addCancelApplyButtons(
      buttons,
      'Apply selected',
      () => {
        const selected = new Set<string>();
        this.groups.forEach((group, index) => {
          if (this.checkboxes[index]?.checked === true) {
            selected.add(group.title);
          }
        });
        this.close();
        if (selected.size === 0) {
          new Notice('No links selected — nothing applied.');
          return;
        }
        this.onApply(selected);
      },
      () => {
        this.close();
      }
    );
  }

  override onClose(): void {
    this.contentEl.empty();
  }
}

/**
 * Preview for a vault run: one checkbox per note that would change.
 * Applying re-runs matching per note inside `vault.process`, so edits
 * made after the scan are respected instead of overwritten.
 */
class VaultPreviewModal extends Modal {
  private readonly checkboxes: Array<{
    readonly box: HTMLInputElement;
    readonly row: VaultPreviewRow;
  }> = [];

  constructor(
    app: App,
    private readonly rows: readonly VaultPreviewRow[],
    private readonly info: {
      readonly eligibleCount: number;
      readonly excludedCount: number;
      readonly optedOutCount: number;
      readonly failedCount: number;
      readonly ambiguousTerms: readonly string[];
      readonly duplicateTitles: readonly string[];
    },
    private readonly onApply: (selected: readonly TFile[]) => void
  ) {
    super(app);
  }

  override onOpen(): void {
    const totalLinks = this.rows.reduce(
      (sum, row) => sum + row.linksCreated,
      0
    );
    this.contentEl.createEl('h2', { text: 'Auto-link vault — preview' });
    const facts = [
      `${this.rows.length} of ${this.info.eligibleCount} eligible note(s) would change (${totalLinks} link(s) total).`,
    ];
    if (this.info.excludedCount > 0) {
      facts.push(
        `${this.info.excludedCount} note(s) in excluded folders are skipped.`
      );
    }
    if (this.info.optedOutCount > 0) {
      facts.push(`${this.info.optedOutCount} note(s) opt out via frontmatter.`);
    }
    if (this.info.failedCount > 0) {
      facts.push(`${this.info.failedCount} note(s) could not be read.`);
    }
    if (this.info.ambiguousTerms.length > 0) {
      facts.push(
        `${this.info.ambiguousTerms.length} ambiguous term(s) ` +
          `(${this.info.ambiguousTerms.slice(0, 3).join(', ')}): exact ` +
          'note titles win over aliases; remaining collisions resolve ' +
          'to the first note by path order.'
      );
    }
    if (this.info.duplicateTitles.length > 0) {
      const shown = this.info.duplicateTitles.slice(0, 3).join(', ');
      const extra =
        this.info.duplicateTitles.length > 3
          ? ` +${this.info.duplicateTitles.length - 3} more`
          : '';
      facts.push(
        `${this.info.duplicateTitles.length} title(s) exist in several ` +
          `folders (${shown}${extra}): links point to the copy in the ` +
          "source note's folder when possible, otherwise the first " +
          'by path order.'
      );
    }
    this.contentEl.createEl('p', { text: facts.join(' ') + ' ' });
    this.contentEl.createEl('p', {
      text:
        'Untick notes to leave them untouched. Files are rewritten on ' +
        'disk when you apply; the "Undo last auto-link run" command can ' +
        'restore them afterwards (this session).',
    });

    const bulkRow = this.contentEl.createDiv();
    bulkRow.style.display = 'flex';
    bulkRow.style.gap = '8px';
    const selectAll = bulkRow.createEl('button', { text: 'Select all' });
    selectAll.addEventListener('click', () => {
      for (const entry of this.checkboxes) {
        entry.box.checked = true;
      }
    });
    const selectNone = bulkRow.createEl('button', { text: 'None' });
    selectNone.addEventListener('click', () => {
      for (const entry of this.checkboxes) {
        entry.box.checked = false;
      }
    });

    const list = createSelectionList(this.contentEl);
    for (const row of this.rows) {
      const line = list.createDiv();
      line.style.display = 'flex';
      line.style.alignItems = 'center';
      line.style.gap = '8px';
      const box = createCheckbox();
      this.checkboxes.push({ box, row });
      line.appendChild(box);
      const shownTitles = row.titles.slice(0, 3).join(', ');
      const extra =
        row.titles.length > 3 ? ` +${row.titles.length - 3} more` : '';
      line.createSpan({
        text: `${row.file.path} — ${row.linksCreated} link(s) (${shownTitles}${extra})`,
      });
    }

    const buttons = this.contentEl.createDiv();
    addCancelApplyButtons(
      buttons,
      'Apply selected',
      () => {
        const selected = this.checkboxes
          .filter((entry) => entry.box.checked)
          .map((entry) => entry.row.file);
        this.close();
        if (selected.length === 0) {
          new Notice('No notes selected — nothing applied.');
          return;
        }
        this.onApply(selected);
      },
      () => {
        this.close();
      }
    );
  }

  override onClose(): void {
    this.contentEl.empty();
  }
}

/** Confirmation for restoring the last run's snapshot. */
class UndoConfirmModal extends Modal {
  constructor(
    app: App,
    private readonly noteCount: number,
    private readonly truncated: boolean,
    private readonly onConfirm: () => void
  ) {
    super(app);
  }

  override onOpen(): void {
    this.contentEl.createEl('h2', { text: 'Undo last auto-link run?' });
    this.contentEl.createEl('p', {
      text:
        `${this.noteCount} note(s) will be restored to exactly what ` +
        'they contained before the last auto-link run. Edits made to ' +
        'those notes since the run will be overwritten.',
    });
    if (this.truncated) {
      this.contentEl.createEl('p', {
        text:
          'Warning: that run exceeded the undo size cap, so only the ' +
          'first changed notes were snapshotted. Later notes from ' +
          'that run cannot be restored by this command.',
      });
    }
    const buttons = this.contentEl.createDiv();
    addCancelApplyButtons(
      buttons,
      'Restore notes',
      () => {
        this.close();
        this.onConfirm();
      },
      () => {
        this.close();
      }
    );
  }

  override onClose(): void {
    this.contentEl.empty();
  }
}
