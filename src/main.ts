/**
 * Plugin entry point.
 *
 * Responsibilities are deliberately thin: load/validate settings, register
 * two commands and the settings tab. All matching logic lives in pure
 * modules under `lib/` and is unit-tested without mocks.
 */

import { MarkdownView, Modal, Notice, Plugin, TFile } from 'obsidian';
import { type App } from 'obsidian';
import { isPathExcluded, normalizePluginSettings } from './types';
import {
  processNoteContent,
  type NoteIndexEntry,
  type ProcessNoteResult,
} from './lib/auto-linker';
import { AutoLinkerSettingTab } from './settings';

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
        this.openVaultConfirmation();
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
   * Segment-boundary matching (see `isPathExcluded`): excluding `Archive`
   * never excludes `Archive2/…`.
   */
  private isExcluded(path: string): boolean {
    return isPathExcluded(path, this.settings.excludedFolders);
  }

  /**
   * Builds the title index used for matching.
   *
   * Sorted by path so duplicate basenames resolve deterministically
   * (shallowest alphabetical path wins).
   */
  private buildIndex(): NoteIndexEntry[] {
    return this.app.vault
      .getMarkdownFiles()
      .filter((file) => !this.isExcluded(file.path))
      .map((file) => ({ title: file.basename, path: file.path }))
      .sort((a, b) => a.path.localeCompare(b.path));
  }

  /**
   * Atomically rewrites one note through {@link Vault.process} using the
   * title index built once per command run (rebuilding it per file made
   * vault runs quadratic). Returns the processing result, or `null` when
   * reading failed.
   */
  private async processFile(
    file: TFile,
    entries: readonly NoteIndexEntry[]
  ): Promise<ProcessNoteResult | null> {
    try {
      let result: ProcessNoteResult | null = null;
      await this.app.vault.process(file, (data: string): string => {
        result = processNoteContent({
          content: data,
          entries,
          settings: this.settings,
          selfTitle: file.basename,
        });
        return result.content;
      });
      return result;
    } catch (error) {
      console.error(
        `[better-auto-linker] Failed to process ${file.path}:`,
        error
      );
      return null;
    }
  }

  /** Command handler: process the currently open markdown note. */
  private async runActiveNote(): Promise<void> {
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (view === null || view.file === null) {
      new Notice('Open a note first.');
      return;
    }
    if (this.isExcluded(view.file.path)) {
      new Notice('This note is in an excluded folder.');
      return;
    }

    const result = await this.processFile(view.file, this.buildIndex());
    if (result === null) {
      new Notice('Auto Linker failed to read this note.');
    } else if (!result.changed) {
      new Notice('No new links found.');
    } else {
      new Notice(`${result.linksCreated} link(s) created.`);
    }
  }

  /** Opens the confirmation modal before any vault-wide rewrite. */
  private openVaultConfirmation(): void {
    const allFiles = this.app.vault.getMarkdownFiles();
    const files = allFiles.filter((file) => !this.isExcluded(file.path));

    if (files.length === 0) {
      new Notice('No eligible notes found in the vault.');
      return;
    }

    new VaultConfirmModal(
      this.app,
      files.length,
      allFiles.length - files.length,
      () => {
        void this.runVault(files);
      }
    ).open();
  }

  /**
   * Processes every eligible note sequentially with a progress notice.
   * The title index is built once for the whole run. Clicking the
   * progress notice cancels the run between files; the summary then
   * reports where it stopped. Failed notes are named in the summary
   * (first one shown) instead of hiding behind "see console" alone.
   */
  private async runVault(files: readonly TFile[]): Promise<void> {
    const progress = new Notice('Auto-linking vault…', 0);
    const entries = this.buildIndex();
    let totalLinks = 0;
    let touchedNotes = 0;
    let processedNotes = 0;
    let cancelled = false;
    const failedPaths: string[] = [];

    const requestCancel = (): void => {
      cancelled = true;
    };
    // Listen on the OUTERMOST notice element: `noticeEl` is deprecated
    // and points at the inner message element on current Obsidian, so a
    // click on the visible notice box does not reach a handler attached
    // there (proven in the headless runtime capture: a click at
    // "(1/402)" did not stop the run). `containerEl` (1.8.7+) wraps the
    // message element and receives bubbled clicks from both.
    const cancelTargets = new Set<HTMLElement>();
    if (progress.containerEl) {
      cancelTargets.add(progress.containerEl);
    }
    if (progress.noticeEl) {
      cancelTargets.add(progress.noticeEl);
    }
    for (const target of cancelTargets) {
      target.addEventListener('click', requestCancel);
    }

    try {
      for (const [index, file] of files.entries()) {
        if (cancelled) {
          break;
        }
        progress.setMessage(
          `Auto-linking vault… (${index + 1}/${files.length})`
        );
        const result = await this.processFile(file, entries);
        processedNotes += 1;
        if (result === null) {
          failedPaths.push(file.path);
        } else if (result.changed) {
          touchedNotes += 1;
          totalLinks += result.linksCreated;
        }
      }
    } finally {
      for (const target of cancelTargets) {
        target.removeEventListener('click', requestCancel);
      }
      progress.hide();
    }

    const stoppedPrefix =
      cancelled && processedNotes < files.length
        ? `Stopped after ${processedNotes}/${files.length} note(s). `
        : '';
    const summary =
      `${stoppedPrefix}Auto-linked ${totalLinks} occurrence(s) ` +
      `in ${touchedNotes} note(s).`;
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
        'Files are rewritten on disk. Only notes that stay open can be ' +
        'undone with Ctrl+Z — take a backup (or commit to version ' +
        'control) before running this on notes you cannot afford to lose.',
    });
    this.contentEl.createEl('p', {
      text: 'Tip: click the progress notice to stop the run early.',
    });

    const buttons = this.contentEl.createDiv();
    buttons.style.display = 'flex';
    buttons.style.justifyContent = 'flex-end';
    buttons.style.gap = '8px';

    const cancel = buttons.createEl('button', { text: 'Cancel' });
    cancel.addEventListener('click', () => this.close());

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
