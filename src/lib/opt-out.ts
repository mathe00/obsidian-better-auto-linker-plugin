/**
 * Per-note opt-out detection (`better-auto-linker: off` frontmatter).
 *
 * Pure functions only - no Obsidian or DOM imports. Split out of
 * auto-linker.ts (untangle U-11): this hand-rolled YAML-subset parser
 * changes for different reasons than the linking pipeline.
 */

/**
 * Whether a parsed frontmatter VALUE opts the note out: boolean `false`
 * or the strings `off`/`false`/`no` (case-insensitive, trimmed). This is
 * the host-side check (security audit S-05) — unioned with the pure text
 * parser {@link hasAutoLinkOptOut} so YAML spellings the parser cannot
 * see (quoted keys, flow mappings, duplicate keys) still protect the note.
 */
export function isAutoLinkOptOutValue(value: unknown): boolean {
  if (value === false) {
    return true;
  }
  if (typeof value !== 'string') {
    return false;
  }
  const lowered = value.trim().toLowerCase();
  return lowered === 'off' || lowered === 'false' || lowered === 'no';
}

/**
 * Whether a frontmatter block opts this note out of auto-linking:
 * `better-auto-linker: off` (also `false`/`no`, case-insensitive).
 */
export function hasAutoLinkOptOut(frontmatter: string): boolean {
  const isOptOutValue = (value: string): boolean =>
    isAutoLinkOptOutValue(value);
  // Block-scalar tracking: lines inside a `key: |`/`>` block are literal
  // text, never keys - an example opt-out line quoted there must not
  // silently opt the whole note out. When the block scalar IS our key's
  // value, only the FULL unfolded scalar decides (a first line of "off"
  // followed by more content is a different value).
  let blockScalarKeyIndent: number | null = null;
  let blockScalarValueLines: string[] | null = null;
  // Minimum indent of any mapping key seen so far: the opt-out key only
  // counts at the top level, i.e. at that minimum - a consistently
  // indented frontmatter block still counts, a nested lookalike doesn't.
  let minKeyIndent = Number.POSITIVE_INFINITY;
  const decideBlockScalar = (): boolean | null =>
    blockScalarValueLines === null
      ? null
      : isOptOutValue(blockScalarValueLines.join(' ').trim().toLowerCase());
  for (const line of frontmatter.split('\n')) {
    const indent = line.length - line.trimStart().length;
    const isBlank = line.trim() === '';
    if (blockScalarKeyIndent !== null) {
      if (isBlank || indent > blockScalarKeyIndent) {
        if (blockScalarValueLines !== null && !isBlank) {
          blockScalarValueLines.push(line.trim());
        }
        continue;
      }
      const decided = decideBlockScalar();
      if (decided !== null) {
        return decided;
      }
      blockScalarKeyIndent = null;
      blockScalarValueLines = null;
    }
    const blockScalar = /^(\s*)(?:[\w.-]+)\s*:\s*[|>][+-]?\s*(?:#.*)?$/.exec(
      line
    );
    if (blockScalar !== null) {
      blockScalarKeyIndent = (blockScalar[1] ?? '').length;
      minKeyIndent = Math.min(minKeyIndent, blockScalarKeyIndent);
      blockScalarValueLines =
        /^\s*better-auto-linker\s*:/u.test(line) &&
        blockScalarKeyIndent === minKeyIndent
          ? []
          : null;
      continue;
    }
    const keyMatch = /^(\s*)[\w.-]+\s*:/u.exec(line);
    if (keyMatch !== null) {
      minKeyIndent = Math.min(minKeyIndent, (keyMatch[1] ?? '').length);
    }
    // Top-level keys only (at the block's minimum key indent): a nested
    // lookalike key is not this note's opt-out property.
    const match = /^(\s*)better-auto-linker\s*:\s*(.+?)\s*$/.exec(line);
    if (match === null || (match[1] ?? '').length !== minKeyIndent) {
      continue;
    }
    let raw = (match[2] ?? '').trim();
    // YAML scalar forms: quoted values keep their quotes in a naive
    // token grab, and a trailing ` # comment` is not part of the value.
    if (raw.startsWith('"') || raw.startsWith("'")) {
      const quote = raw.charAt(0);
      const closing = raw.indexOf(quote, 1);
      raw = closing === -1 ? raw.slice(1) : raw.slice(1, closing);
    } else {
      raw = (raw.split(/\s+#/u)[0] ?? '').trim();
    }
    const value = raw.toLowerCase();
    return isOptOutValue(value);
  }
  return decideBlockScalar() ?? false;
}
