/**
 * Pure extraction of indexable note metadata from parsed frontmatter.
 *
 * The host hands over Obsidian's already-YAML-parsed frontmatter record;
 * everything after that is pure and unit-tested here (test audit EX-1:
 * this parsing used to live inline in the plugin entry, where a typo
 * would silently drop every alias vault-wide with no test signal).
 * No Obsidian or DOM imports.
 */

/** Frontmatter-derived index data for one note. */
export interface NoteFrontmatter {
  /** Frontmatter `aliases:` entries (strings only, order preserved). */
  readonly aliases: readonly string[];
  /** Frontmatter `title` property, when it is a string. */
  readonly frontmatterTitle?: string | undefined;
}

/**
 * Reads `aliases` (array of strings, or a single string) and `title`
 * (string only) out of a parsed frontmatter record. Non-string array
 * members are filtered; every other shape yields no title. Missing
 * frontmatter yields empty aliases and no title.
 */
export function parseNoteFrontmatter(
  frontmatter: Readonly<Record<string, unknown>> | undefined
): NoteFrontmatter {
  const rawAliases: unknown = frontmatter?.['aliases'];
  const aliases = Array.isArray(rawAliases)
    ? rawAliases.filter((alias): alias is string => typeof alias === 'string')
    : typeof rawAliases === 'string'
      ? [rawAliases]
      : [];
  const fmTitle: unknown = frontmatter?.['title'];
  return {
    aliases,
    frontmatterTitle: typeof fmTitle === 'string' ? fmTitle : undefined,
  };
}
