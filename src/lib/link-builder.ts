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
  switch (settings.linkType) {
    case 'simple-wikilink':
      return `[[${options?.qualifiedTarget ?? match.title}]]`;
    case 'wikilink': {
      const alias = settings.preserveCase ? match.matchedText : match.title;
      const target = options?.qualifiedTarget ?? match.title;
      if (alias === match.title && options?.qualifiedTarget === undefined) {
        return `[[${match.title}]]`;
      }
      if (alias === match.title) {
        return `[[${target}]]`;
      }
      const separator = options?.escapePipeForTable === true ? '\\|' : '|';
      return `[[${target}${separator}${alias}]]`;
    }
    case 'markdown': {
      const label = settings.preserveCase ? match.matchedText : match.title;
      return `[${label}](${encodeLinkTarget(targetPath ?? match.title)})`;
    }
  }
}
