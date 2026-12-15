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
  type App,
  type Plugin,
  type ButtonComponent,
  type DropdownComponent,
  type TextAreaComponent,
  type ToggleComponent,
} from 'obsidian';
import {
  LINK_TYPES,
  MINIMUM_TITLE_LENGTH_MAX,
  MINIMUM_TITLE_LENGTH_MIN,
  createDefaultSettings,
  isLinkType,
  parseExcludedFoldersText,
  parseIgnoredTitlesText,
  type AutoLinkerSettings,
  type LinkType,
} from './types';
/**
 * What the tab needs from the plugin entry point (untangle U-14): the
 * concrete plugin class stays in main.ts; the tab depends only on this
 * structural host shape, breaking the type-only settings↔main cycle.
 * The constructor still receives a real `Plugin` for the Obsidian base
 * class (intersection below) - runtime behavior is unchanged.
 */
export interface SettingsHost {
  settings: AutoLinkerSettings;
  saveSettings(): Promise<void>;
}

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
  /** Debounce/commit state for the Ignored Titles textarea. */
  private ignoredTitlesTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingIgnoredText: string | null = null;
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
  private includeAliasesToggle: ToggleComponent | null = null;
  private minimumLengthDropdown: DropdownComponent | null = null;
  private skipHeadingsToggle: ToggleComponent | null = null;
  private firstOccurrenceToggle: ToggleComponent | null = null;
  private previewToggle: ToggleComponent | null = null;
  private ignoredTitlesText: TextAreaComponent | null = null;
  /**
   * Serialization queue for settings writes: overlapping whole-object
   * writes to data.json could otherwise complete out of order, and a
   * late failure could roll back a newer successful save.
   */
  private writeQueue: Promise<void> = Promise.resolve();
  /**
   * Last snapshot KNOWN to be on disk. Rollback must return here, never
   * to a per-call `previous` that may itself never have been saved
   * (two queued changes both failing would otherwise restore the
   * intermediate unsaved snapshot). Seeded on first persist from the
   * settings loaded at startup (which came from disk).
   */
  private lastSavedSettings: AutoLinkerSettings | null = null;

  private readonly host: SettingsHost;

  constructor(app: App, plugin: Plugin & SettingsHost) {
    super(app, plugin);
    this.host = plugin;
  }

  /**
   * Leaving the tab must never lose a not-yet-committed textarea edit:
   * flush the pending Excluded Folders text and drop any armed timer.
   */
  override hide(): void {
    this.flushExcludedFolders();
    this.flushIgnoredTitles();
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
    this.addIncludeAliasesSetting();
    this.addMinimumTitleLengthSetting();
    this.addIgnoreAccentsSetting();
    this.addSkipSelfReferencesSetting();
    this.addSkipHeadingsSetting();
    this.addFirstOccurrenceOnlySetting();
    this.addPreviewBeforeApplySetting();
    this.addExcludedFoldersSetting();
    this.addIgnoredTitlesSetting();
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
    // Assign synchronously, before queueing: handlers build their next
    // snapshot by spreading `plugin.settings`, so a queued-but-unassigned
    // snapshot would let a later handler spread stale state and silently
    // lost-update the earlier change.
    const previous = this.host.settings;
    this.lastSavedSettings ??= previous;
    this.host.settings = settings;
    const run = async (): Promise<boolean> => {
      const toSave = this.host.settings;
      try {
        await this.host.saveSettings();
        this.lastSavedSettings = toSave;
        return true;
      } catch (error) {
        console.error('[better-auto-linker] Failed to save settings:', error);
        if (this.host.settings === settings) {
          const rollbackTarget = this.lastSavedSettings ?? previous;
          this.host.settings = rollbackTarget;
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
    const settings = this.host.settings;
    this.linkTypeDropdown?.setValue(settings.linkType);
    this.preserveCaseToggle
      ?.setValue(settings.preserveCase)
      .setDisabled(settings.linkType === 'simple-wikilink');
    this.ignoreAccentsToggle?.setValue(settings.ignoreAccents);
    this.skipSelfReferencesToggle?.setValue(settings.skipSelfReferences);
    this.excludedFoldersText?.setValue(settings.excludedFolders.join('\n'));
    this.includeAliasesToggle?.setValue(settings.includeAliases);
    this.minimumLengthDropdown?.setValue(String(settings.minimumTitleLength));
    this.skipHeadingsToggle?.setValue(settings.skipHeadings);
    this.firstOccurrenceToggle?.setValue(settings.firstOccurrenceOnly);
    this.previewToggle?.setValue(settings.previewBeforeApply);
    this.ignoredTitlesText?.setValue(settings.ignoredTitles.join('\n'));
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
          .setValue(this.host.settings.linkType)
          .onChange((value) => {
            if (!isLinkType(value)) {
              return;
            }
            void this.persistSettings({
              ...this.host.settings,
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
          .setValue(this.host.settings.preserveCase)
          .setDisabled(this.host.settings.linkType === 'simple-wikilink')
          .onChange((value) => {
            void this.persistSettings({
              ...this.host.settings,
              preserveCase: value,
            });
          });
      });
  }

  private addIncludeAliasesSetting(): void {
    new Setting(this.containerEl)
      .setName('Include Aliases and Frontmatter Titles')
      .setDesc(
        'Also link frontmatter aliases (and the title property) of each note: typing an alias creates a link to the note, keeping the alias as display text.'
      )
      .addToggle((toggle) => {
        this.includeAliasesToggle = toggle;
        return toggle
          .setValue(this.host.settings.includeAliases)
          .onChange((value) => {
            void this.persistSettings({
              ...this.host.settings,
              includeAliases: value,
            });
          });
      });
  }

  private addMinimumTitleLengthSetting(): void {
    new Setting(this.containerEl)
      .setName('Minimum Title Length')
      .setDesc(
        'Shortest note title (or alias) that may be linked, in characters. Keeps one-letter titles from linking every matching word.'
      )
      .addDropdown((dropdown) => {
        this.minimumLengthDropdown = dropdown;
        for (
          let length = MINIMUM_TITLE_LENGTH_MIN;
          length <= MINIMUM_TITLE_LENGTH_MAX;
          length += 1
        ) {
          dropdown.addOption(String(length), String(length));
        }
        return dropdown
          .setValue(String(this.host.settings.minimumTitleLength))
          .onChange((value) => {
            const parsed = Number.parseInt(value, 10);
            if (
              !Number.isInteger(parsed) ||
              parsed < MINIMUM_TITLE_LENGTH_MIN ||
              parsed > MINIMUM_TITLE_LENGTH_MAX
            ) {
              return;
            }
            void this.persistSettings({
              ...this.host.settings,
              minimumTitleLength: parsed,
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
          .setValue(this.host.settings.ignoreAccents)
          .onChange((value) => {
            void this.persistSettings({
              ...this.host.settings,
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
          .setValue(this.host.settings.skipSelfReferences)
          .onChange((value) => {
            void this.persistSettings({
              ...this.host.settings,
              skipSelfReferences: value,
            });
          });
      });
  }

  private addSkipHeadingsSetting(): void {
    new Setting(this.containerEl)
      .setName('Skip Heading Lines')
      .setDesc('Never create links inside heading lines (# …).')
      .addToggle((toggle) => {
        this.skipHeadingsToggle = toggle;
        return toggle
          .setValue(this.host.settings.skipHeadings)
          .onChange((value) => {
            void this.persistSettings({
              ...this.host.settings,
              skipHeadings: value,
            });
          });
      });
  }

  private addFirstOccurrenceOnlySetting(): void {
    new Setting(this.containerEl)
      .setName('Link First Occurrence Only')
      .setDesc(
        'Link only the first mention of each title per note, leaving later mentions as plain text.'
      )
      .addToggle((toggle) => {
        this.firstOccurrenceToggle = toggle;
        return toggle
          .setValue(this.host.settings.firstOccurrenceOnly)
          .onChange((value) => {
            void this.persistSettings({
              ...this.host.settings,
              firstOccurrenceOnly: value,
            });
          });
      });
  }

  private addPreviewBeforeApplySetting(): void {
    new Setting(this.containerEl)
      .setName('Preview Before Applying')
      .setDesc(
        'Show a reviewable preview (per title for one note, per note for the vault) before any file is rewritten. Turn off to apply immediately.'
      )
      .addToggle((toggle) => {
        this.previewToggle = toggle;
        return toggle
          .setValue(this.host.settings.previewBeforeApply)
          .onChange((value) => {
            void this.persistSettings({
              ...this.host.settings,
              previewBeforeApply: value,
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
          .setValue(this.host.settings.excludedFolders.join('\n'))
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
    if (folders.join('\n') === this.host.settings.excludedFolders.join('\n')) {
      this.pendingExcludedText = null;
      return;
    }
    void this.persistSettings({
      ...this.host.settings,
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
        if (area?.inputEl.isConnected === true) {
          area.inputEl.focus();
        }
      }
    });
  }

  private addIgnoredTitlesSetting(): void {
    new Setting(this.containerEl)
      .setName('Ignored Titles')
      .setDesc(
        'Words that are never turned into links, even when a note has that title — one per line. Matching follows the accent/case settings above.'
      )
      .addTextArea((text) => {
        this.ignoredTitlesText = text;
        text
          .setPlaceholder('TODO\nIntroduction')
          .setValue(this.host.settings.ignoredTitles.join('\n'))
          .onChange((value) => {
            this.scheduleIgnoredTitlesSave(value);
          });
        // Same commit-on-blur model as Excluded Folders.
        text.inputEl.addEventListener('blur', () => {
          this.flushIgnoredTitles();
        });
        return text;
      });
  }

  /** Debounces Ignored Titles commits, mirroring the folders textarea. */
  private scheduleIgnoredTitlesSave(value: string): void {
    this.pendingIgnoredText = value;
    if (this.ignoredTitlesTimer !== null) {
      clearTimeout(this.ignoredTitlesTimer);
    }
    this.ignoredTitlesTimer = setTimeout(() => {
      this.flushIgnoredTitles();
    }, 600);
  }

  /** Commits pending Ignored Titles text; restores typed text on failure. */
  private flushIgnoredTitles(): void {
    if (this.ignoredTitlesTimer !== null) {
      clearTimeout(this.ignoredTitlesTimer);
      this.ignoredTitlesTimer = null;
    }
    if (this.pendingIgnoredText === null) {
      return;
    }
    const text = this.pendingIgnoredText;
    const titles = parseIgnoredTitlesText(text);
    if (titles.join('\n') === this.host.settings.ignoredTitles.join('\n')) {
      this.pendingIgnoredText = null;
      return;
    }
    void this.persistSettings({
      ...this.host.settings,
      ignoredTitles: titles,
    }).then((saved) => {
      if (this.pendingIgnoredText !== text) {
        return;
      }
      if (saved) {
        this.pendingIgnoredText = null;
      } else {
        const area = this.ignoredTitlesText;
        area?.setValue(text);
        if (area?.inputEl.isConnected === true) {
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
      '$$math$$ and $inline$ math, HTML tags, `%%comments%%` and hashtags.',
      'Bare URLs and file paths (docs/spec.md stays untouched).',
      "A note's own title and aliases (when Skip Self-references is enabled).",
      'Notes carrying `better-auto-linker: off` in their frontmatter.',
    ];
    containerEl.createEl('ul', {}, (list) => {
      for (const item of protections) {
        list.createEl('li', { text: item });
      }
    });

    containerEl.createEl('h3', { text: 'Matching rules' });
    const rules = [
      'Longest titles win when several titles overlap.',
      'Matching is case-insensitive (and accent-insensitive when enabled), including ß→ss, œ→oe and curly apostrophes.',
      'Adjacent punctuation stays outside the created link.',
      'Whole words only: a title is never linked inside a longer word.',
      'Frontmatter aliases and the title property match too (when enabled); exact titles beat aliases.',
      'When a title exists in several folders, the copy in the source note folder wins.',
      'Preview before applying, and undo the last run with the "Undo last auto-link run" command.',
    ];
    containerEl.createEl('ul', {}, (list) => {
      for (const item of rules) {
        list.createEl('li', { text: item });
      }
    });
  }
}
