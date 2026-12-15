/**
 * Confirmation and preview modals (extracted from main.ts, untangle
 * U-01/U-03): one generic labeled selection-row component and one
 * Cancel/Apply button row shared by every dialog, so upcoming
 * learned-alias/section previews reuse the same construction instead
 * of copying a modal skeleton a third time.
 *
 * Accessibility (UX audit 2026-12-15): every dialog gets an accessible
 * name from its heading (UX-02), and every preview row is a real
 * `<label>` wrapping its checkbox (UX-01: whole-row click target,
 * screen-reader name from the row text).
 */

import { Modal, type App, type TFile } from 'obsidian';
import type { AutoLinkerSettings } from '../types';
import type { ProcessedMatchDetail } from '../lib/auto-linker';
import { buildLink } from '../lib/link-builder';
import { surfaceKey } from '../lib/matcher';
import type { LearnedAliasProposal } from '../lib/learned-aliases';

/** One changed note found by a dry-run vault scan. */
export interface VaultPreviewRow {
  readonly file: TFile;
  readonly linksCreated: number;
  readonly titles: readonly string[];
}

let dialogCounter = 0;

/** Gives a modal an accessible name tied to its heading (UX-02). */
function nameDialog(modal: Modal, heading: HTMLElement): void {
  dialogCounter += 1;
  const id = `better-auto-linker-dialog-${dialogCounter}`;
  heading.id = id;
  modal.containerEl.setAttribute('aria-labelledby', id);
}

/**
 * Shared Cancel/Apply button row. Cancel is created first (initial
 * focus), so Enter can never trigger the applying action by default -
 * the deliberate order verified in the 2026-12-14 rendered audit.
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
 * One labeled selection row (UX-01): a `<label>` wrapping the checkbox
 * and its text, so the whole row toggles selection and assistive tech
 * announces the row text as the checkbox name.
 */
function createCheckboxRow(
  parent: HTMLElement,
  text: string
): HTMLInputElement {
  const label = parent.createEl('label');
  label.style.display = 'flex';
  label.style.alignItems = 'center';
  label.style.gap = '8px';
  label.style.cursor = 'pointer';
  const box = createCheckbox();
  label.appendChild(box);
  label.createSpan({ text });
  return box;
}

/**
 * Simple confirm/cancel dialog guarding the destructive vault-wide run.
 * Cancel is created first (and receives the initial focus), so Enter
 * can never trigger the destructive action by default. Verified in
 * the rendered audit capture (2026-12-14).
 */
export class VaultConfirmModal extends Modal {
  constructor(
    app: App,
    private readonly noteCount: number,
    private readonly excludedCount: number,
    private readonly onConfirm: () => void
  ) {
    super(app);
  }

  override onOpen(): void {
    const heading = this.contentEl.createEl('h2', {
      text: 'Auto-link entire vault?',
    });
    nameDialog(this, heading);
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
    addCancelApplyButtons(
      buttons,
      'Run auto-linker',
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

/**
 * Preview for the active note: one checkbox per (title, surface) pair
 * (all checked), occurrence counts, and a sample of the text that
 * would be linked. Grouping by surface, not title alone (UX-08):
 * frontmatter/learned aliases of one note are distinct surfaces the
 * user may want to accept independently. Applying re-matches inside
 * `vault.process` restricted to the selected surface keys, so the
 * preview can never write stale offsets.
 */
export class ActiveNotePreviewModal extends Modal {
  private readonly groups: Array<{
    readonly title: string;
    readonly key: string;
    readonly count: number;
    readonly sample: string;
    readonly example: string;
  }>;
  private readonly selections: Array<{
    readonly box: HTMLInputElement;
    readonly key: string;
  }> = [];
  private readonly duplicateTitles: ReadonlySet<string>;
  private readonly ambiguousTerms: readonly string[];

  constructor(
    app: App,
    details: readonly ProcessedMatchDetail[],
    settings: AutoLinkerSettings,
    duplicateTitles: readonly string[],
    ambiguousTerms: readonly string[],
    private readonly snapshotMayTruncate: boolean,
    private readonly learnedLinkCount: number,
    private readonly ambiguousSectionCount: number,
    private readonly onApply: (selected: ReadonlySet<string>) => void
  ) {
    super(app);
    this.duplicateTitles = new Set(duplicateTitles);
    this.ambiguousTerms = ambiguousTerms;
    const bySurface = new Map<
      string,
      { title: string; count: number; sample: string; example: string }
    >();
    for (const detail of details) {
      const key = surfaceKey(
        detail.title,
        detail.matchedText,
        settings.ignoreAccents
      );
      const group = bySurface.get(key);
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
            ...(detail.section === undefined
              ? {}
              : { section: detail.section }),
          },
          detail.targetPath,
          settings,
          {
            qualifiedTarget: detail.qualifiedTarget,
            escapePipeForTable: detail.inTable,
          }
        );
        bySurface.set(key, {
          title: detail.title,
          count: 1,
          sample: detail.matchedText,
          example,
        });
      } else {
        bySurface.set(key, {
          title: group.title,
          count: group.count + 1,
          sample: group.sample,
          example: group.example,
        });
      }
    }
    this.groups = [...bySurface.entries()].map(([key, group]) => ({
      title: group.title,
      key,
      count: group.count,
      sample: group.sample,
      example: group.example,
    }));
  }

  override onOpen(): void {
    const heading = this.contentEl.createEl('h2', {
      text: 'Create these links?',
    });
    nameDialog(this, heading);
    this.contentEl.createEl('p', {
      text:
        'Untick anything you do not want linked in this note, then ' +
        'apply. Nothing has been changed yet.',
    });
    if (this.snapshotMayTruncate) {
      this.contentEl.createEl('p', {
        text:
          'Warning: this note is large enough that the undo snapshot ' +
          'may exceed its size cap — the run may not be fully undoable.',
      });
    }
    if (this.learnedLinkCount > 0) {
      this.contentEl.createEl('p', {
        text:
          `${this.learnedLinkCount} link(s) come from learned aliases ` +
          '(display text already used in existing links in this vault).',
      });
    }
    if (this.ambiguousSectionCount > 0) {
      this.contentEl.createEl('p', {
        text:
          `${this.ambiguousSectionCount} section name(s) exist in ` +
          'several notes and were not linked (ambiguous).',
      });
    }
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
    if (this.ambiguousTerms.length > 0) {
      // Same capped sentence as the vault preview (UX-07/UX-09): the
      // active-note flow must not resolve collisions silently either.
      const shown = this.ambiguousTerms.slice(0, 3).join(', ');
      const extra =
        this.ambiguousTerms.length > 3
          ? ` +${this.ambiguousTerms.length - 3} more`
          : '';
      this.contentEl.createEl('p', {
        text:
          `${this.ambiguousTerms.length} ambiguous term(s) ` +
          `(${shown}${extra}): exact note titles win over aliases; ` +
          'remaining collisions resolve to the first note by path order.',
      });
    }
    const list = createSelectionList(this.contentEl);
    for (const group of this.groups) {
      const label =
        `"${group.sample}" → ${group.example}` +
        ` (${group.count} occurrence(s))`;
      const box = createCheckboxRow(list, label);
      this.selections.push({ box, key: group.key });
    }
    const status = this.contentEl.createEl('p');
    const buttons = this.contentEl.createDiv();
    addCancelApplyButtons(
      buttons,
      'Apply selected',
      () => {
        const selected = new Set<string>();
        for (const selection of this.selections) {
          if (selection.box.checked) {
            selected.add(selection.key);
          }
        }
        if (selected.size === 0) {
          // Stay open with an inline message (UX-04): closing here
          // forced a full rescan to reopen the preview.
          status.setText('No links selected — nothing applied.');
          return;
        }
        this.close();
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
export class VaultPreviewModal extends Modal {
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
      /** Scan-time estimate says the undo snapshot may hit its cap (UX-06). */
      readonly snapshotMayTruncate: boolean;
      /** Links that would come from learned aliases (H1). */
      readonly learnedLinkCount: number;
      /** Eligible notes Obsidian had not indexed yet at harvest (H1). */
      readonly unindexedCount: number;
      /** Section names shared by several notes, never linked (H2). */
      readonly ambiguousSectionCount: number;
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
    const heading = this.contentEl.createEl('h2', {
      text: 'Auto-link vault — preview',
    });
    nameDialog(this, heading);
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
      const shownAmbiguous = this.info.ambiguousTerms.slice(0, 3).join(', ');
      const extraAmbiguous =
        this.info.ambiguousTerms.length > 3
          ? ` +${this.info.ambiguousTerms.length - 3} more`
          : '';
      facts.push(
        `${this.info.ambiguousTerms.length} ambiguous term(s) ` +
          `(${shownAmbiguous}${extraAmbiguous}): exact ` +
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
    if (this.info.snapshotMayTruncate) {
      facts.push(
        'Warning: the undo snapshot may exceed its size cap — not every ' +
          'changed note can be restored afterwards.'
      );
    }
    if (this.info.learnedLinkCount > 0) {
      facts.push(
        `${this.info.learnedLinkCount} link(s) come from learned aliases ` +
          '(display text already used in existing links in this vault).'
      );
    }
    if (this.info.ambiguousSectionCount > 0) {
      facts.push(
        `${this.info.ambiguousSectionCount} section name(s) exist in ` +
          'several notes and were not linked (ambiguous).'
      );
    }
    if (this.info.unindexedCount > 0) {
      facts.push(
        `${this.info.unindexedCount} note(s) are not fully indexed by ` +
          'Obsidian yet — learned aliases and section names from them ' +
          'are unavailable this run.'
      );
    }
    // One fact per line (UX-09): the single-paragraph wall made the
    // facts unskimmable as they grew (cap warning, learned counts...).
    for (const fact of facts) {
      this.contentEl.createEl('p', { text: fact });
    }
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
      const shownTitles = row.titles.slice(0, 3).join(', ');
      const extra =
        row.titles.length > 3 ? ` +${row.titles.length - 3} more` : '';
      const box = createCheckboxRow(
        list,
        `${row.file.path} — ${row.linksCreated} link(s) (${shownTitles}${extra})`
      );
      this.checkboxes.push({ box, row });
    }

    const status = this.contentEl.createEl('p');
    const buttons = this.contentEl.createDiv();
    addCancelApplyButtons(
      buttons,
      'Apply selected',
      () => {
        const selected = this.checkboxes
          .filter((entry) => entry.box.checked)
          .map((entry) => entry.row.file);
        if (selected.length === 0) {
          // Stay open (UX-04): reopening used to cost a full rescan.
          status.setText('No notes selected — nothing applied.');
          return;
        }
        this.close();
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
export class UndoConfirmModal extends Modal {
  constructor(
    app: App,
    private readonly noteCount: number,
    private readonly truncated: boolean,
    private readonly onConfirm: () => void
  ) {
    super(app);
  }

  override onOpen(): void {
    const heading = this.contentEl.createEl('h2', {
      text: 'Undo last auto-link run?',
    });
    nameDialog(this, heading);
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

/**
 * Learned-alias proposer (O-3): surfaces found in existing links
 * that are not authored as frontmatter aliases anywhere yet. Every
 * row is checked by default; NOTHING is written unless the user
 * applies with the row still checked - the modal is the per-item
 * confirmation gate for the plugin's only frontmatter write.
 */
export class ProposeLearnedAliasesModal extends Modal {
  private readonly selections: Array<{
    readonly box: HTMLInputElement;
    readonly proposal: LearnedAliasProposal;
  }> = [];

  constructor(
    app: App,
    private readonly proposals: readonly LearnedAliasProposal[],
    private readonly onApply: (
      selected: readonly LearnedAliasProposal[]
    ) => void
  ) {
    super(app);
  }

  override onOpen(): void {
    const heading = this.contentEl.createEl('h2', {
      text: 'Propose learned aliases?',
    });
    nameDialog(this, heading);
    this.contentEl.createEl('p', {
      text:
        'These display texts are already used in links to the target ' +
        'note, but are not authored aliases yet. Adding one appends it ' +
        'to the note\u2019s frontmatter aliases — untick anything you ' +
        'do not want saved. Added aliases are not covered by ' +
        '\u201CUndo last auto-link run\u201D; remove them from ' +
        'frontmatter manually if needed.',
    });
    const list = createSelectionList(this.contentEl);
    // Render cap (judge R1 D13): the harvest can mint thousands of
    // proposals; an unbounded modal freezes the UI. Rows beyond the
    // cap stay unproposed this run and are named in the count below.
    const RENDER_CAP = 100;
    for (const proposal of this.proposals.slice(0, RENDER_CAP)) {
      const box = createCheckboxRow(
        list,
        `\u201C${proposal.term}\u201D \u2192 ${proposal.title} ` +
          `(${proposal.count} existing link(s))`
      );
      this.selections.push({ box, proposal });
    }
    if (this.proposals.length > RENDER_CAP) {
      this.contentEl.createEl('p', {
        text:
          `${this.proposals.length - RENDER_CAP} more proposal(s) not ` +
          'shown — add the ones above first, then reopen this command.',
      });
    }
    const status = this.contentEl.createEl('p');
    const buttons = this.contentEl.createDiv();
    addCancelApplyButtons(
      buttons,
      'Add selected as aliases',
      () => {
        const selected = this.selections
          .filter((selection) => selection.box.checked)
          .map((selection) => selection.proposal);
        if (selected.length === 0) {
          status.setText('No aliases selected — nothing written.');
          return;
        }
        this.close();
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
