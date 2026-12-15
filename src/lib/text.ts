/**
 * Low-level text helpers shared by the matching pipeline.
 * Pure functions only - no Obsidian or DOM imports.
 */

/**
 * Escapes all regular-expression metacharacters so an arbitrary string
 * (e.g. a note title containing `(v2)`) can be embedded in a pattern.
 */
export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Result of splitting a note into its YAML frontmatter and body. */
export interface FrontmatterSplit {
  /**
   * Frontmatter block **including** the opening and closing `---` fences and
   * their trailing newline. Empty string when the note has no frontmatter.
   */
  readonly frontmatter: string;
  /** Everything after the frontmatter (or the whole text when none). */
  readonly body: string;
}

/**
 * Splits a leading YAML frontmatter block off the content.
 *
 * A block only counts when the very first line is exactly `---` (trailing
 * whitespace tolerated) and a matching closing fence appears later on its own
 * line. Unterminated blocks are treated as plain content, mirroring how
 * Obsidian renders them.
 */
export function splitFrontmatter(content: string): FrontmatterSplit {
  // Reject immediately unless the file starts with an opening fence line.
  if (!/^---[ \t]*(?:\r?\n|$)/.test(content)) {
    return { frontmatter: '', body: content };
  }

  let offset = content.indexOf('\n');
  offset = offset === -1 ? content.length : offset + 1;

  while (offset < content.length) {
    let end = content.indexOf('\n', offset);
    if (end === -1) {
      end = content.length;
    }
    const line = content.slice(offset, end).replace(/[ \t\r]+$/u, '');
    const nextOffset = end + 1;

    if (line === '---') {
      return {
        // Include the closing fence and its newline in the preserved block.
        frontmatter: content.slice(0, Math.min(nextOffset, content.length)),
        body: content.slice(Math.min(nextOffset, content.length)),
      };
    }
    offset = nextOffset;
  }

  // No closing fence found: not valid frontmatter after all.
  return { frontmatter: '', body: content };
}

/** Accent-stripped text plus the mapping needed to get indices back. */
export interface NormalizedText {
  /** Text with diacritics removed (length <= original length). */
  readonly text: string;
  /**
   * `map[i]` is the index in the **original** text of the character that
   * produced normalized character `i`. This is what allows matches found in
   * the normalized text to be applied to the original text with byte-perfect
   * precision - something the Python predecessor got subtly wrong because
   * NFD decomposition shifts offsets.
   */
  readonly map: number[];
}

const COMBINING_MARK = /\p{M}/u;

/**
 * Letters that NFD does not decompose into an ASCII base, folded to their
 * conventional ASCII spelling (`ß` → `ss`, `œ` → `oe`, …). Every folded
 * character maps back to the source letter's index, so a match on "ss"
 * still spans exactly the original "ß".
 */
const SPECIAL_FOLDS: Readonly<Record<string, string>> = {
  ß: 'ss',
  ẞ: 'SS',
  æ: 'ae',
  Æ: 'AE',
  œ: 'oe',
  Œ: 'OE',
  ø: 'o',
  Ø: 'O',
  đ: 'd',
  Đ: 'D',
  ł: 'l',
  Ł: 'L',
  þ: 'th',
  Þ: 'TH',
  ð: 'd',
  Ð: 'D',
};

/**
 * Typographic variants folded to their plain counterpart, one character to
 * one character: non-breaking spaces (ubiquitous in copy-pasted text),
 * curly quotes/apostrophes (the default in French word processors) and
 * Unicode dashes. Without this a title stored with a straight apostrophe
 * would never match body text typed with a curly one.
 */
const PUNCTUATION_FOLDS: Readonly<Record<string, string>> = {
  '\u00A0': ' ', // no-break space
  '\u202F': ' ', // narrow no-break space
  '\u2007': ' ', // figure space
  '\u2018': "'", // left single quote
  '\u2019': "'", // right single quote / typographic apostrophe
  '\u201A': "'", // single low-9 quote
  '\u02BC': "'", // modifier letter apostrophe
  '\u201C': '"', // left double quote
  '\u201D': '"', // right double quote
  '\u201E': '"', // double low-9 quote
  '\u00AB': '"', // left guillemet «
  '\u00BB': '"', // right guillemet »
  '\u2010': '-', // hyphen
  '\u2011': '-', // non-breaking hyphen
  '\u2012': '-', // figure dash
  '\u2013': '-', // en dash
  '\u2014': '-', // em dash
  '\u2015': '-', // horizontal bar
  '\u2212': '-', // minus sign
};

/** Zero-width space: dropped entirely (produces no output slot). */
const DROPPED_CHARS: ReadonlySet<string> = new Set(['\u200B']);

/**
 * Removes diacritics while keeping an index map back to the source text.
 *
 * Each code point is NFD-decomposed and its combining marks dropped;
 * letters without an NFD decomposition are folded via
 * {@link SPECIAL_FOLDS} and typographic punctuation via
 * {@link PUNCTUATION_FOLDS}. Every UTF-16 slot of the result points back
 * at its source code point's start offset (`map.length === text.length`),
 * so ranges never tear surrogate pairs apart and regex offsets translate
 * losslessly - something the Python predecessor got subtly wrong because
 * NFD decomposition shifts offsets.
 */
export function stripAccentsWithMap(text: string): NormalizedText {
  const outChars: string[] = [];
  const map: number[] = [];
  let index = 0;

  for (const ch of text) {
    const originalIndex = index;
    index += ch.length;

    if (ch < '\x80') {
      // ASCII fast path: no decomposition possible.
      outChars.push(ch);
      map.push(originalIndex);
      continue;
    }

    if (DROPPED_CHARS.has(ch)) {
      continue;
    }
    const specialFold = SPECIAL_FOLDS[ch];
    if (specialFold !== undefined) {
      for (const foldedChar of specialFold) {
        outChars.push(foldedChar);
        map.push(originalIndex);
      }
      continue;
    }
    const punctuationFold = PUNCTUATION_FOLDS[ch];
    if (punctuationFold !== undefined) {
      outChars.push(punctuationFold);
      map.push(originalIndex);
      continue;
    }

    for (const part of ch.normalize('NFD')) {
      if (COMBINING_MARK.test(part)) {
        continue;
      }
      outChars.push(part);
      map.push(originalIndex);
      if (part.length === 2) {
        // Astral plane character: occupy a second UTF-16 slot so that map
        // stays aligned with UTF-16 string indices (not array positions).
        map.push(originalIndex);
      }
    }
  }

  return { text: outChars.join(''), map };
}
