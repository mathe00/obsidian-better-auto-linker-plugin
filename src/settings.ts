/**
 * Global settings tab.
 *
 * Every input validates before touching state; unknown dropdown values are
 * ignored instead of persisted.
 */

import {
  Notice,
  PluginSettingTab,
  Setting,
  type ButtonComponent,
  type DropdownComponent,
  type TextAreaComponent,
  type ToggleComponent,
} from 'obsidian';
import { type App } from 'obsidian';
import {
  LINK_TYPES,
  createDefaultSettings,
  isLinkType,
  parseExcludedFoldersText,
  type AutoLinkerSettings,
  type LinkType,
} from './types';
// Type-only: avoids a runtime circular dependency with the entry point.
import type BetterAutoLinkerPlugin from './main';

/** Human labels for the link syntax dropdown. */
const LINK_TYPE_LABELS: Record<LinkType, string> = {
  wikilink: 'Wikilink (with alias)',
  'simple-wikilink': 'Simple wikilink',
  markdown: 'Markdown link',
};

/** Settings tab listing every option plus inline documentation. */
export class AutoLinkerSettingTab extends PluginSettingTab {
  /** Debounce/commit state for the Excluded Folders textarea. */
  private excludedFoldersTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingExcludedText: string | null = null;
  /** Disarm timer for the two-click Restore-defaults confirmation. */
  private resetDisarmTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * Live handle on the Preserve Case toggle so the Link Type dropdown
   * can disable it while Simple wikilink makes it a no-op.
   */
  private preserveCaseToggle: ToggleComponent | null = null;
  /** Live handles used to resync control values after a failed save. */
  private linkTypeDropdown: DropdownComponent | null = null;
  private ignoreAccentsToggle: ToggleComponent | null = null;
  private skipSelfReferencesToggle: ToggleComponent | null = null;
  private excludedFoldersText: TextAreaComponent | null = null;
  /**
   * Serialization queue for settings writes: overlapping whole-object
   * writes to data.json could otherwise complete out of order, and a
   * late failure could roll back a newer successful save.
   */
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(
    app: App,
    private readonly plugin: BetterAutoLinkerPlugin
  ) {
    super(app, plugin);
  }

  /**
   * Leaving the tab must never lose a not-yet-committed textarea edit:
   * flush the pending Excluded Folders text and drop any armed timer.
   */
  override hide(): void {
    this.flushExcludedFolders();
    if (this.resetDisarmTimer !== null) {
      clearTimeout(this.resetDisarmTimer);
      this.resetDisarmTimer = null;
    }
  }

  override display(): void {
    const { containerEl } = this;
    containerEl.empty();

    containerEl.createEl('h2', { text: 'Better Auto Linker Settings' });

    this.addLinkTypeSetting();
    this.addPreserveCaseSetting();
    this.addIgnoreAccentsSetting();
    this.addSkipSelfReferencesSetting();
    this.addExcludedFoldersSetting();
    this.addResetSettingsSetting();

    containerEl.createEl('hr');
    this.renderDocumentation();
  }

  // ------------------------------------------------------------------
  // Individual settings
  // ------------------------------------------------------------------

  /**
   * Persists settings through a serialized write queue with a visible
   * failure path. On a rejected write the in-memory settings roll back
   * to the snapshot taken when this write runs (only if no newer write
   * has replaced them since), live controls are re-synced to the values
   * actually on disk WITHOUT rebuilding the tab DOM (focus and typed
   * text survive), and a Notice says the change was NOT saved. Returns
   * whether the write succeeded.
   */
  private persistSettings(settings: AutoLinkerSettings): Promise<boolean> {
    const run = async (): Promise<boolean> => {
      const previous = this.plugin.settings;
      this.plugin.settings = settings;
      try {
        await this.plugin.saveSettings();
        return true;
      } catch (error) {
        console.error('[better-auto-linker] Failed to save settings:', error);
        if (this.plugin.settings === settings) {
          this.plugin.settings = previous;
          this.syncControlsFromSettings();
          new Notice(
            'Settings could not be saved — your previous settings were restored. See the console for details.'
          );
        } else {
          new Notice(
            'A settings change could not be saved, but newer settings were saved after it. See the console for details.'
          );
        }
        return false;
      }
    };
    const result = this.writeQueue.then(run);
    this.writeQueue = result.then(
      () => undefined,
      () => undefined
    );
    return result;
  }

  /**
   * Pushes current plugin.settings back into the live controls in
   * place (no DOM rebuild): used after a failed save rollback and
   * after Restore defaults. Programmatic setValue does not fire the
   * controls' change handlers, and focus stays where it is.
   */
  private syncControlsFromSettings(): void {
    const settings = this.plugin.settings;
    this.linkTypeDropdown?.setValue(settings.linkType);
    this.preserveCaseToggle
      ?.setValue(settings.preserveCase)
      .setDisabled(settings.linkType === 'simple-wikilink');
    this.ignoreAccentsToggle?.setValue(settings.ignoreAccents);
    this.skipSelfReferencesToggle?.setValue(settings.skipSelfReferences);
    this.excludedFoldersText?.setValue(settings.excludedFolders.join('\n'));
  }

  private addLinkTypeSetting(): void {
    new Setting(this.containerEl)
      .setName('Link Type')
      .setDesc(
        'Syntax used for created links: [[Title|matched text]], [[Title]], or [matched text](path.md).'
      )
      .addDropdown((dropdown) => {
        this.linkTypeDropdown = dropdown;
        for (const linkType of LINK_TYPES) {
          dropdown.addOption(linkType, LINK_TYPE_LABELS[linkType]);
        }
        return dropdown
          .setValue(this.plugin.settings.linkType)
          .onChange((value) => {
            if (!isLinkType(value)) {
              return;
            }
            void this.persistSettings({
              ...this.plugin.settings,
              linkType: value,
            });
            // Preserve Case has no effect under simple wikilinks: mirror
            // that in the control instead of only documenting it.
            this.preserveCaseToggle?.setDisabled(value === 'simple-wikilink');
          });
      });
  }

  private addPreserveCaseSetting(): void {
    new Setting(this.containerEl)
      .setName('Preserve Original Case')
      .setDesc(
        'Keep the casing found in your text ([[Title|oRiginal]] / [oRiginal](…)). Ignored by simple wikilinks.'
      )
      .addToggle((toggle) => {
        this.preserveCaseToggle = toggle;
        return toggle
          .setValue(this.plugin.settings.preserveCase)
          .setDisabled(this.plugin.settings.linkType === 'simple-wikilink')
          .onChange((value) => {
            void this.persistSettings({
              ...this.plugin.settings,
              preserveCase: value,
            });
          });
      });
  }

  private addIgnoreAccentsSetting(): void {
    new Setting(this.containerEl)
      .setName('Ignore Accents When Matching')
      .setDesc(
        "If enabled, 'cafe' in your text can link to a note titled 'Café'."
      )
      .addToggle((toggle) => {
        this.ignoreAccentsToggle = toggle;
        return toggle
          .setValue(this.plugin.settings.ignoreAccents)
          .onChange((value) => {
            void this.persistSettings({
              ...this.plugin.settings,
              ignoreAccents: value,
            });
          });
      });
  }

  private addSkipSelfReferencesSetting(): void {
    new Setting(this.containerEl)
      .setName('Skip Self-references')
      .setDesc('Never link a note title inside the note itself.')
      .addToggle((toggle) => {
        this.skipSelfReferencesToggle = toggle;
        return toggle
          .setValue(this.plugin.settings.skipSelfReferences)
          .onChange((value) => {
            void this.persistSettings({
              ...this.plugin.settings,
              skipSelfReferences: value,
            });
          });
      });
  }

  private addExcludedFoldersSetting(): void {
    new Setting(this.containerEl)
      .setName('Excluded Folders')
      .setDesc(
        'Folder paths whose notes are never processed, one per line. Leading slashes and trailing slashes are ignored.'
      )
      .addTextArea((text) => {
        this.excludedFoldersText = text;
        text
          .setPlaceholder('Archive\nTemplates/Subfolder')
          .setValue(this.plugin.settings.excludedFolders.join('\n'))
          .onChange((value) => {
            this.scheduleExcludedFoldersSave(value);
          });
        // Commit on blur too: leaving the field must persist immediately,
        // not wait for the debounce timer. hide() flushes as a backstop.
        text.inputEl.addEventListener('blur', () => {
          this.flushExcludedFolders();
        });
        return text;
      });
  }

  /**
   * Debounces textarea commits: Obsidian fires onChange per keystroke,
   * and saving data.json per keystroke (with silent trim/filter making
   * the persisted value diverge from what is typed) is the wrong save
   * model for a multi-line text control. Commit after a short pause,
   * on blur, or on hide() — always through the shared normalizer.
   */
  private scheduleExcludedFoldersSave(value: string): void {
    this.pendingExcludedText = value;
    if (this.excludedFoldersTimer !== null) {
      clearTimeout(this.excludedFoldersTimer);
    }
    this.excludedFoldersTimer = setTimeout(() => {
      this.flushExcludedFolders();
    }, 600);
  }

  /**
   * Commits any pending Excluded Folders text (no-op when unchanged).
   * The pending text is kept until the write succeeds: on failure the
   * textarea gets its typed text back (the rollback resync overwrote
   * it with the on-disk value) and regains focus, instead of the typed
   * folders silently vanishing.
   */
  private flushExcludedFolders(): void {
    if (this.excludedFoldersTimer !== null) {
      clearTimeout(this.excludedFoldersTimer);
      this.excludedFoldersTimer = null;
    }
    if (this.pendingExcludedText === null) {
      return;
    }
    const text = this.pendingExcludedText;
    const folders = parseExcludedFoldersText(text);
    if (
      folders.join('\n') === this.plugin.settings.excludedFolders.join('\n')
    ) {
      this.pendingExcludedText = null;
      return;
    }
    void this.persistSettings({
      ...this.plugin.settings,
      excludedFolders: folders,
    }).then((saved) => {
      if (this.pendingExcludedText !== text) {
        // Newer typing superseded this commit; its own flush will run.
        return;
      }
      if (saved) {
        this.pendingExcludedText = null;
      } else {
        const area = this.excludedFoldersText;
        area?.setValue(text);
        if (area?.inputEl.isConnected) {
          area.inputEl.focus();
        }
      }
    });
  }

  /**
   * Restore-defaults control: two clicks on the same button confirm
   * (first click arms it for a few seconds with an explicit label
   * change — no modal, no hidden state). Confirming persists the
   * factory defaults and re-renders; a failed save rolls back via
   * persistSettings and leaves the button usable again.
   */
  private addResetSettingsSetting(): void {
    let armed = false;
    new Setting(this.containerEl)
      .setName('Restore Default Settings')
      .setDesc(
        'Reset the link type, toggles, and excluded folders to their defaults.'
      )
      .addButton((button) => {
        button.setButtonText('Restore defaults').onClick(() => {
          if (!armed) {
            armed = true;
            button.setButtonText('Click again to confirm');
            if (this.resetDisarmTimer !== null) {
              clearTimeout(this.resetDisarmTimer);
            }
            this.resetDisarmTimer = setTimeout(() => {
              armed = false;
              this.resetDisarmTimer = null;
              button.setButtonText('Restore defaults');
            }, 4000);
            return;
          }
          if (this.resetDisarmTimer !== null) {
            clearTimeout(this.resetDisarmTimer);
            this.resetDisarmTimer = null;
          }
          armed = false;
          void this.restoreDefaultSettings(button);
        });
        return button;
      });
  }

  private async restoreDefaultSettings(button: ButtonComponent): Promise<void> {
    const restored = await this.persistSettings(createDefaultSettings());
    if (restored) {
      // Resync in place: a full display() rebuild would drop focus.
      this.syncControlsFromSettings();
      button.setButtonText('Restore defaults');
      new Notice('Default settings restored.');
    } else {
      button.setButtonText('Restore defaults');
    }
  }

  // ------------------------------------------------------------------
  // Inline documentation
  // ------------------------------------------------------------------

  private renderDocumentation(): void {
    const { containerEl } = this;

    containerEl.createEl('h2', { text: 'What gets protected' });
    containerEl.createEl('p', {
      text: 'The auto-linker never touches:',
    });

    const protections = [
      'YAML frontmatter (preserved verbatim).',
      'Fenced code blocks (``` or ~~~) and inline `code`.',
      'Existing wikilinks, embeds and markdown links/images.',
      '$$math$$ blocks and HTML comments.',
      "A note's own title (when Skip Self-references is enabled).",
    ];
    containerEl.createEl('ul', {}, (list) => {
      for (const item of protections) {
        list.createEl('li', { text: item });
      }
    });

    containerEl.createEl('h3', { text: 'Matching rules' });
    const rules = [
      'Longest titles win when several titles overlap.',
      'Matching is case-insensitive (and accent-insensitive when enabled).',
      'Adjacent punctuation stays outside the created link.',
      'Whole words only: a title is never linked inside a longer word.',
    ];
    containerEl.createEl('ul', {}, (list) => {
      for (const item of rules) {
        list.createEl('li', { text: item });
      }
    });
  }
}
