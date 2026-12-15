/**
 * Link construction from a matched title.
 * Pure functions only - no Obsidian or DOM imports.
 */

import type { TitleMatch } from './matcher';
import type { AutoLinkerSettings } from '../types';

/**
 * Percent-encodes a vault path for use inside a markdown link target.
 * `/` separators are preserved; everything unsafe (spaces, parentheses,
 * non-ASCII characters like `é`) is percent-encoded.
 */
export function encodeLinkTarget(path: string): string {
  return path
    .split('/')
    .map((segment) =>
      encodeURIComponent(segment).replace(
        /[!'()*]/gu,
        (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`
      )
    )
    .join('/');
}

/**
 * Whether a string can be emitted raw as a wikilink target (title or
 * folder-qualified path). Obsidian wikilink syntax has no escaping for
 * `[ ] | # ^` or newlines outside tables, so any of those characters in
 * a vault-controlled title/folder would break out of the link syntax
 * and inject arbitrary wikilinks/embeds into the rewritten note
 * (security audit S-01). Markdown targets are percent-encoded instead
 * and are not subject to this check.
 */
export function hasUnsafeWikilinkTarget(value: string): boolean {
  return /[[\]|#^\n\r]/u.test(value);
}

/** Escapes the characters that would end a markdown link label early. */
function escapeMarkdownLabel(value: string): string {
  return value
    .replace(/\\/gu, '\\\\')
    .replace(/\[/gu, '\\[')
    .replace(/\]/gu, '\\]');
}

/**
 * Renders the replacement link for one match according to the settings:
 * - `simple-wikilink` → `[[Title]]`
 * - `wikilink` → `[[Title|alias]]`, collapsing to `[[Title]]` when the alias
 *   would be byte-identical to the title (no useless pipes).
 * - `markdown` → `[label](encoded target)`
 *
 * @param match the matched occurrence
 * @param targetPath vault-relative path of the note (with `.md`);
 *   `undefined` falls back to linking by bare title (markdown targets then
 *   use the title text, letting Obsidian resolve it).
 */
/** Optional rendering context for {@link buildLink}. */
export interface BuildLinkOptions {
  /**
   * Folder-qualified link target (`Folder/Title`, no extension) to use
   * for wikilinks when several notes share the same basename - without
   * it the same-folder resolution computed by the caller would be
   * discarded by the wikilink styles.
   */
  readonly qualifiedTarget?: string | undefined;
  /**
   * The match sits on a table row: escape the alias pipe as `\|`, which
   * Obsidian requires inside tables (otherwise the pipe splits cells).
   */
  readonly escapePipeForTable?: boolean | undefined;
}

export function buildLink(
  match: TitleMatch,
  targetPath: string | undefined,
  settings: AutoLinkerSettings,
  options?: BuildLinkOptions
): string {
  // Inside a table EVERY unescaped pipe in the emitted syntax would
  // split the cell - separator, target, alias and label alike.
  const escapePipes = (value: string): string =>
    options?.escapePipeForTable === true
      ? value.replace(/(?<!\\)\|/gu, '\\|')
      : value;
  const separator = options?.escapePipeForTable === true ? '\\|' : '|';
  // Section targets (roadmap H2) are ALWAYS piped in wikilink styles:
  // a bare [[Note#Heading]] renders as "Note > Heading" visible text,
  // silently rewriting what the author typed as plain "Heading".
  const section = match.section;
  const sectionSuffix = section === undefined ? '' : `#${section}`;
  switch (settings.linkType) {
    case 'simple-wikilink': {
      // Qualified duplicates keep the title as VISIBLE text: a bare
      // [[Folder/Title]] would render the path instead of the title.
      // A qualified target equal to the bare title (root copy) needs
      // no qualifier at all - never emit [[Title|Title]].
      const qualified = options?.qualifiedTarget;
      if (
        section === undefined &&
        (qualified === undefined || qualified === match.title)
      ) {
        return `[[${escapePipes(match.title)}]]`;
      }
      const baseTarget = qualified ?? match.title;
      const display =
        section === undefined
          ? match.title
          : settings.preserveCase
            ? match.matchedText
            : section;
      return `[[${escapePipes(baseTarget)}${sectionSuffix}${separator}${escapePipes(display)}]]`;
    }
    case 'wikilink': {
      const alias = settings.preserveCase
        ? match.matchedText
        : (section ?? match.title);
      const qualified = options?.qualifiedTarget;
      const targetBase = qualified ?? match.title;
      const target = escapePipes(`${targetBase}${sectionSuffix}`);
      if (
        section === undefined &&
        alias === match.title &&
        (qualified === undefined || qualified === match.title)
      ) {
        return `[[${escapePipes(match.title)}]]`;
      }
      // Collapse (alias === title) must NOT drop the alias when a
      // qualified target exists: bare [[Folder/Title]] would display
      // the path instead of the title. Section matches never collapse
      // for the same reason (bare renders "Note > Heading").
      return `[[${target}${separator}${escapePipes(alias)}]]`;
    }
    case 'markdown': {
      const rawLabel = settings.preserveCase
        ? match.matchedText
        : (section ?? match.title);
      // The label sits inside [...]: escape brackets/backslash so a crafted
      // title (preserveCase off) cannot close the label and inject syntax.
      // The target side is already percent-encoded by encodeLinkTarget;
      // the section fragment gets the same per-segment encoding.
      const label = escapePipes(escapeMarkdownLabel(rawLabel));
      const target =
        encodeLinkTarget(targetPath ?? match.title) +
        (section === undefined ? '' : `#${encodeLinkTarget(section)}`);
      return `[${label}](${target})`;
    }
  }
}
