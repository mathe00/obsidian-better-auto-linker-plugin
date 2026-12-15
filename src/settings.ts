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

/** Boolean setting keys driven by toggle descriptors (U-04). */
type BooleanSettingKey =
  | 'preserveCase'
  | 'includeAliases'
  | 'includeLearnedAliases'
  | 'includeSectionLinks'
  | 'ignoreAccents'
  | 'skipSelfReferences'
  | 'skipHeadings'
  | 'firstOccurrenceOnly'
  | 'previewBeforeApply';

/**
 * One boolean toggle row, declaratively (U-04/DRY-01): adding a toggle
 * is one descriptor entry - the adder, the handle registry, the
 * failed-save resync, and the persist patch all derive from it,
 * instead of encoding each key at four sites by hand.
 */
interface ToggleDescriptor {
  readonly key: BooleanSettingKey;
  readonly name: string;
  readonly desc: string;
  readonly apply: (
    settings: AutoLinkerSettings,
    value: boolean
  ) => AutoLinkerSettings;
}

const PRESERVE_CASE_DESCRIPTOR: ToggleDescriptor = {
  key: 'preserveCase',
  name: 'Preserve Original Case',
  desc: 'Keep the casing found in your text ([[Title|oRiginal]] / [oRiginal](…)). Ignored by simple wikilinks.',
  apply: (settings, value) => ({ ...settings, preserveCase: value }),
};

const INCLUDE_ALIASES_DESCRIPTOR: ToggleDescriptor = {
  key: 'includeAliases',
  name: 'Include Aliases and Frontmatter Titles',
  desc: 'Also link frontmatter aliases (and the title property) of each note: typing an alias creates a link to the note, keeping the alias as display text.',
  apply: (settings, value) => ({ ...settings, includeAliases: value }),
};

const INCLUDE_LEARNED_ALIASES_DESCRIPTOR: ToggleDescriptor = {
  key: 'includeLearnedAliases',
  name: 'Learned Aliases from Existing Links',
  desc: 'Also link display texts already used in links elsewhere in your vault: where a note writes [[Café|coffeehouse]], plain “coffeehouse” mentions can link to Café too. Learned at each run and shown in previews; exact titles and frontmatter aliases win collisions.',
  apply: (settings, value) => ({ ...settings, includeLearnedAliases: value }),
};

const INCLUDE_SECTION_LINKS_DESCRIPTOR: ToggleDescriptor = {
  key: 'includeSectionLinks',
  name: 'Section Links from Heading Names',
  desc: 'Also link plain heading-name mentions to sections: writing a unique heading name from another note creates [[Note#Heading|name]]. Headings that appear in several notes are never linked (ambiguous), and exact titles/aliases win collisions.',
  apply: (settings, value) => ({ ...settings, includeSectionLinks: value }),
};

const MATCHING_TOGGLE_DESCRIPTORS: readonly ToggleDescriptor[] = [
  {
    key: 'ignoreAccents',
    name: 'Ignore Accents When Matching',
    desc: "If enabled, 'cafe' in your text can link to a note titled 'Café'.",
    apply: (settings, value) => ({ ...settings, ignoreAccents: value }),
  },
  {
    key: 'skipSelfReferences',
    name: 'Skip Self-references',
    desc: 'Never link a note title inside the note itself.',
    apply: (settings, value) => ({ ...settings, skipSelfReferences: value }),
  },
  {
    key: 'skipHeadings',
    name: 'Skip Heading Lines',
    desc: 'Never create links inside heading lines (# …).',
    apply: (settings, value) => ({ ...settings, skipHeadings: value }),
  },
  {
    key: 'firstOccurrenceOnly',
    name: 'Link First Occurrence Only',
    desc: 'Link only the first mention of each title per note, leaving later mentions as plain text.',
    apply: (settings, value) => ({
      ...settings,
      firstOccurrenceOnly: value,
    }),
  },
  {
    key: 'previewBeforeApply',
    name: 'Preview Before Applying',
    desc: 'Show a reviewable preview (per title for one note, per note for the vault) before any file is rewritten. Turn off to apply immediately.',
    apply: (settings, value) => ({
      ...settings,
      previewBeforeApply: value,
    }),
  },
];

/**
 * Resyncs a toggle's underlying native input with its value (UX-03):
 * Obsidian's `setValue` drives the visual knob class but, measured in
 * the DOM audit, leaves `input.checked` diverged - assistive tech
 * reads the input, so a rolled-back save must set both.
 */
function syncToggleValue(toggle: ToggleComponent, value: boolean): void {
  toggle.setValue(value);
  const input = toggle.toggleEl.querySelector('input');
  if (input instanceof HTMLInputElement) {
    input.checked = value;
  }
}

/**
 * Disables a toggle for real (UX-11): `setDisabled` only styles the
 * container (measured: the input stays enabled and focusable), so the
 * native input's disabled attribute is set too.
 */
function setToggleDisabled(toggle: ToggleComponent, disabled: boolean): void {
  toggle.setDisabled(disabled);
  const input = toggle.toggleEl.querySelector('input');
  if (input instanceof HTMLInputElement) {
    input.disabled = disabled;
  }
}

/** Wiring for one debounced multi-line list textarea (U-05/DRY-02). */
interface DebouncedListFieldSpec {
  readonly parse: (text: string) => string[];
  readonly current: () => readonly string[];
  readonly apply: (values: readonly string[]) => Promise<boolean>;
  readonly area: () => TextAreaComponent | null;
}

/**
 * Debounce/commit state machine for a list textarea (U-05): Obsidian
 * fires onChange per keystroke, and saving data.json per keystroke
 * (with silent normalization making the persisted value diverge from
 * what is typed) is the wrong save model. Commit after a short pause,
 * on blur, or on hide() — always through the shared normalizer. The
 * pending text is kept until the write succeeds: on failure the
 * textarea gets its typed text back and regains focus.
 */
class DebouncedListField {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private pendingText: string | null = null;

  constructor(private readonly spec: DebouncedListFieldSpec) {}

  schedule(value: string): void {
    this.pendingText = value;
    if (this.timer !== null) {
      clearTimeout(this.timer);
    }
    this.timer = setTimeout(() => {
      this.flush();
    }, 600);
  }

  flush(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.pendingText === null) {
      return;
    }
    const text = this.pendingText;
    const values = this.spec.parse(text);
    if (values.join('\n') === this.spec.current().join('\n')) {
      this.pendingText = null;
      return;
    }
    void this.spec.apply(values).then((saved) => {
      if (this.pendingText !== text) {
        // Newer typing superseded this commit; its own flush will run.
        return;
      }
      if (saved) {
        this.pendingText = null;
      } else {
        const area = this.spec.area();
        area?.setValue(text);
        if (area?.inputEl.isConnected === true) {
          area.inputEl.focus();
        }
      }
    });
  }
}

/** Human labels for the link syntax dropdown. */
const LINK_TYPE_LABELS: Record<LinkType, string> = {
  wikilink: 'Wikilink (with alias)',
  'simple-wikilink': 'Simple wikilink',
  markdown: 'Markdown link',
};

/** Settings tab listing every option plus inline documentation. */
export class AutoLinkerSettingTab extends PluginSettingTab {
  /** Disarm timer for the two-click Restore-defaults confirmation. */
  private resetDisarmTimer: ReturnType<typeof setTimeout> | null = null;
  /** Live dropdown/textarea handles used to resync after a failed save. */
  private linkTypeDropdown: DropdownComponent | null = null;
  private minimumLengthDropdown: DropdownComponent | null = null;
  private excludedFoldersText: TextAreaComponent | null = null;
  private ignoredTitlesText: TextAreaComponent | null = null;
  /** Live boolean-toggle handles by key, registered by the descriptor loop. */
  private readonly toggleControls = new Map<
    BooleanSettingKey,
    ToggleComponent
  >();
  /** Debounced commit state for the two list textareas (U-05). */
  private readonly excludedFoldersField: DebouncedListField;
  private readonly ignoredTitlesField: DebouncedListField;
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
    this.excludedFoldersField = new DebouncedListField({
      parse: parseExcludedFoldersText,
      current: () => this.host.settings.excludedFolders,
      apply: (folders) =>
        this.persistSettings({
          ...this.host.settings,
          excludedFolders: [...folders],
        }),
      area: () => this.excludedFoldersText,
    });
    this.ignoredTitlesField = new DebouncedListField({
      parse: parseIgnoredTitlesText,
      current: () => this.host.settings.ignoredTitles,
      apply: (titles) =>
        this.persistSettings({
          ...this.host.settings,
          ignoredTitles: [...titles],
        }),
      area: () => this.ignoredTitlesText,
    });
  }

  /**
   * Leaving the tab must never lose a not-yet-committed textarea edit:
   * flush the pending Excluded Folders text and drop any armed timer.
   */
  override hide(): void {
    this.excludedFoldersField.flush();
    this.ignoredTitlesField.flush();
    if (this.resetDisarmTimer !== null) {
      clearTimeout(this.resetDisarmTimer);
      this.resetDisarmTimer = null;
    }
  }

  override display(): void {
    const { containerEl } = this;
    containerEl.empty();

    containerEl.createEl('h2', { text: 'Better Auto Linker Settings' });

    // Section headings (UX-10): at 13+ controls the flat tab (docs
    // below the fold) needs landmarks to scan by.
    containerEl.createEl('h3', { text: 'Links' });
    this.addLinkTypeSetting();
    this.addToggleSetting(PRESERVE_CASE_DESCRIPTOR);

    containerEl.createEl('h3', { text: 'Matching' });
    this.addToggleSetting(INCLUDE_ALIASES_DESCRIPTOR);
    this.addToggleSetting(INCLUDE_LEARNED_ALIASES_DESCRIPTOR);
    this.addToggleSetting(INCLUDE_SECTION_LINKS_DESCRIPTOR);
    this.addMinimumTitleLengthSetting();
    for (const descriptor of MATCHING_TOGGLE_DESCRIPTORS) {
      this.addToggleSetting(descriptor);
    }

    containerEl.createEl('h3', { text: 'Scope' });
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
    for (const [key, toggle] of this.toggleControls) {
      syncToggleValue(toggle, settings[key]);
    }
    this.syncPreserveCaseDisabled();
    this.excludedFoldersText?.setValue(settings.excludedFolders.join('\n'));
    this.minimumLengthDropdown?.setValue(String(settings.minimumTitleLength));
    this.ignoredTitlesText?.setValue(settings.ignoredTitles.join('\n'));
  }

  /**
   * Mirrors "Preserve Case is a no-op under simple wikilinks" into the
   * live control (UX-11: really disabled, input included).
   */
  private syncPreserveCaseDisabled(): void {
    const toggle = this.toggleControls.get('preserveCase');
    if (toggle !== undefined) {
      setToggleDisabled(
        toggle,
        this.host.settings.linkType === 'simple-wikilink'
      );
    }
  }

  /** Generic boolean-toggle adder driven by a descriptor (U-04). */
  private addToggleSetting(descriptor: ToggleDescriptor): void {
    new Setting(this.containerEl)
      .setName(descriptor.name)
      .setDesc(descriptor.desc)
      .addToggle((toggle) => {
        this.toggleControls.set(descriptor.key, toggle);
        toggle.setValue(this.host.settings[descriptor.key]);
        if (descriptor.key === 'preserveCase') {
          setToggleDisabled(
            toggle,
            this.host.settings.linkType === 'simple-wikilink'
          );
        }
        return toggle.onChange((value) => {
          void this.persistSettings(
            descriptor.apply(this.host.settings, value)
          );
        });
      });
  }

  private addLinkTypeSetting(): void {
    new Setting(this.containerEl)
      .setName('Link Type')
      .setDesc(
        'Syntax used for created links: [[Title|matched text]], [[Title]], or [matched text](path.md).'
      )
      .addDropdown((dropdown) => {
        this.linkTypeDropdown = dropdown;
        // Programmatic name for the bare <select> (UX-11).
        dropdown.selectEl.setAttribute('aria-label', 'Link Type');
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
            // (persistSettings already assigned the new settings
            // synchronously, so the helper reads the fresh link type.)
            this.syncPreserveCaseDisabled();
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
        dropdown.selectEl.setAttribute('aria-label', 'Minimum Title Length');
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

  private addExcludedFoldersSetting(): void {
    new Setting(this.containerEl)
      .setName('Excluded Folders')
      .setDesc(
        'Folder paths whose notes are never processed, one per line. Leading slashes and trailing slashes are ignored.'
      )
      .addTextArea((text) => {
        this.excludedFoldersText = text;
        text.inputEl.setAttribute('aria-label', 'Excluded Folders');
        text
          .setPlaceholder('Archive\nTemplates/Subfolder')
          .setValue(this.host.settings.excludedFolders.join('\n'))
          .onChange((value) => {
            this.excludedFoldersField.schedule(value);
          });
        // Commit on blur too: leaving the field must persist immediately,
        // not wait for the debounce timer. hide() flushes as a backstop.
        text.inputEl.addEventListener('blur', () => {
          this.excludedFoldersField.flush();
        });
        return text;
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
        text.inputEl.setAttribute('aria-label', 'Ignored Titles');
        text
          .setPlaceholder('TODO\nIntroduction')
          .setValue(this.host.settings.ignoredTitles.join('\n'))
          .onChange((value) => {
            this.ignoredTitlesField.schedule(value);
          });
        // Same commit-on-blur model as Excluded Folders.
        text.inputEl.addEventListener('blur', () => {
          this.ignoredTitlesField.flush();
        });
        return text;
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
        'Reset ALL settings — link type, every toggle, minimum title length, excluded folders and ignored titles — to their defaults.'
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
