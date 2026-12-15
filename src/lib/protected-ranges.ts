/**
 * Structural protection scanner.
 *
 * Computes the character ranges of a markdown body where auto-linking must
 * never happen: code, existing links, math and HTML comments. This replaces
 * the Python script's midpoint heuristic with real structural analysis.
 * Pure functions only - no Obsidian or DOM imports.
 */

import { escapeRegExp } from './text';

/** Half-open character range `[start, end)` inside a text. */
export interface TextRange {
  readonly start: number;
  readonly end: number;
}

/**
 * Collects the ranges of every match of a pure pattern (dry-audit
 * DRY-04): the scanners below differ only in their pattern. Stateful
 * scanners (toggle, cursor, stack-based) keep their explicit loops.
 */
function collectPatternRanges(text: string, pattern: RegExp): TextRange[] {
  const ranges: TextRange[] = [];
  for (const match of text.matchAll(pattern)) {
    ranges.push({ start: match.index, end: match.index + match[0].length });
  }
  return ranges;
}

/** One scanned line: `text` excludes the line terminator. */
interface LineSlice {
  readonly text: string;
  readonly start: number;
}

/** Iterates every line with its absolute offsets (newline excluded). */
function* iterateLines(text: string): Generator<LineSlice> {
  let start = 0;
  while (start < text.length) {
    const end = text.indexOf('\n', start);
    if (end === -1) {
      yield { text: text.slice(start), start };
      return;
    }
    yield { text: text.slice(start, end), start };
    start = end + 1;
  }
}

/**
 * Fenced code blocks, following the CommonMark closing rules a renderer
 * applies: a closing fence is a run of at least as many of the opening
 * character (` or ~) as the opener, followed by nothing but whitespace -
 * an info string (` ```md `) or a shorter run inside a longer fence is
 * code content, not a closer. A backtick opener whose info string
 * contains a backtick is not a fence at all.
 */
function fencedCodeRanges(text: string): TextRange[] {
  const ranges: TextRange[] = [];
  const openingFence = /^[ \t]{0,3}(`{3,}|~{3,})(.*)$/u;
  const closingFence = /^[ \t]{0,3}(`+|~+)[ \t]*\r?$/u;

  let openStart: number | undefined;
  let openChar = '';
  let openLength = 0;

  for (const line of iterateLines(text)) {
    if (openStart === undefined) {
      const match = openingFence.exec(line.text);
      if (match === null) {
        continue;
      }
      const marker: string = match[1] ?? '';
      const info: string = match[2] ?? '';
      if (marker.startsWith('`') && info.includes('`')) {
        continue;
      }
      openStart = line.start;
      openChar = marker.charAt(0);
      openLength = marker.length;
      continue;
    }
    const closing = closingFence.exec(line.text);
    const run: string = closing?.[1] ?? '';
    let runIsOpenChar = run.length > 0;
    for (const char of run) {
      if (char !== openChar) {
        runIsOpenChar = false;
      }
    }
    if (run.length >= openLength && runIsOpenChar) {
      ranges.push({ start: openStart, end: line.start + line.text.length });
      openStart = undefined;
      openChar = '';
      openLength = 0;
    }
    // Anything else (shorter run, info string, other character) is code
    // content inside the still-open fence.
  }

  if (openStart !== undefined) {
    // Unterminated fence: protect everything to the end, like a renderer.
    ranges.push({ start: openStart, end: text.length });
  }
  return ranges;
}

/** Inline code spans built from paired equal-length backtick runs. */
function inlineCodeRanges(text: string): TextRange[] {
  const ranges: TextRange[] = [];

  interface BacktickRun {
    readonly start: number;
    readonly length: number;
  }
  const stack: BacktickRun[] = [];

  for (const match of text.matchAll(/`+/gu)) {
    const run: BacktickRun = {
      start: match.index,
      length: match[0].length,
    };
    // CommonMark-style closing: the nearest unmatched run of EQUAL length,
    // even when shorter runs sit between opener and closer.
    let openIndex = stack.length - 1;
    while (openIndex >= 0 && stack[openIndex]?.length !== run.length) {
      openIndex -= 1;
    }

    const opener = openIndex >= 0 ? stack[openIndex] : undefined;
    if (opener !== undefined) {
      ranges.push({ start: opener.start, end: run.start + run.length });
      stack.splice(openIndex, 1);
    } else {
      stack.push(run);
    }
  }
  // Unpaired runs stay unprotected - there is nothing reliable to protect.
  return ranges;
}

/** Wikilinks and embeds (`[[...]]`, including `![[...]]`). */
function wikilinkRanges(text: string): TextRange[] {
  const ranges: TextRange[] = [];
  let openStart: number | undefined;

  for (const match of text.matchAll(/\[\[|\]\]/gu)) {
    const index = match.index;
    if (match[0] === '[[') {
      // Ignore nested openings - keep the outermost one.
      openStart ??= index;
    } else if (openStart !== undefined) {
      ranges.push({ start: openStart, end: index + 2 });
      openStart = undefined;
    }
  }
  if (openStart !== undefined) {
    // Unterminated opener: a renderer would swallow the rest of the note.
    ranges.push({ start: openStart, end: text.length });
  }
  return ranges;
}

/**
 * Markdown links and images: `[label](target)` / `![alt](target)`.
 * Cursor-driven linear scan (security audit S-02): the equivalent regex
 * re-scans to end-of-line for every unmatched `[`, which is quadratic on
 * inputs like `[`×N. Labels may contain BALANCED brackets (CommonMark
 * link text, judge R3 R3A-02: `[a [b] c](dest)` is one link), so the
 * label scan depth-counts to the matching `]`; nesting deeper than
 * the cap fails fast (advance one char), keeping every attempt
 * bounded and the scan linear on crafted bracket floods.
 */
function markdownLinkRanges(text: string): TextRange[] {
  const MAX_LABEL_DEPTH = 8;
  const ranges: TextRange[] = [];
  let cursor = 0;
  while (cursor < text.length) {
    const open = text.indexOf('[', cursor);
    if (open === -1) {
      break;
    }
    let depth = 1;
    let labelEnd = open + 1;
    while (labelEnd < text.length && text.charAt(labelEnd) !== '\n') {
      const ch = text.charAt(labelEnd);
      if (ch === '[') {
        depth += 1;
        if (depth > MAX_LABEL_DEPTH) {
          break;
        }
      } else if (ch === ']') {
        depth -= 1;
        if (depth === 0) {
          break;
        }
      }
      labelEnd += 1;
    }
    if (
      depth !== 0 ||
      text.charAt(labelEnd) !== ']' ||
      text.charAt(labelEnd + 1) !== '('
    ) {
      cursor = open + 1;
      continue;
    }
    let targetEnd = labelEnd + 2;
    while (
      targetEnd < text.length &&
      text.charAt(targetEnd) !== ')' &&
      text.charAt(targetEnd) !== '\n'
    ) {
      targetEnd += 1;
    }
    if (text.charAt(targetEnd) !== ')') {
      // No ')' exists between this '(' and end-of-line, so no later
      // '[' on this line can complete a target either (re-audit
      // R2-02: resuming at labelEnd+1 rescans the line per bracket,
      // quadratic on inputs like '[x](' * N). Skip the whole line.
      cursor = targetEnd + 1;
      continue;
    }
    ranges.push({ start: open, end: targetEnd + 1 });
    cursor = targetEnd + 1;
  }
  return ranges;
}

/** Block-level math spans delimited by `$$`. */
function mathBlockRanges(text: string): TextRange[] {
  return collectPatternRanges(text, /\$\$[\s\S]*?\$\$/gu);
}

/**
 * Delimited spans tracked with a toggle scanner (`<!-- … -->`,
 * `%% … %%`): an opener without its closer protects everything to the end
 * of the note, exactly as a renderer would swallow that text (CommonMark
 * HTML-block rule). A lazy regex pair-match would leave the tail of an
 * unterminated comment linkable.
 */
function toggleDelimitedRanges(
  text: string,
  open: string,
  close: string
): TextRange[] {
  const ranges: TextRange[] = [];
  let openStart: number | undefined;
  const tokenPattern = new RegExp(
    `${escapeRegExp(open)}|${escapeRegExp(close)}`,
    'gu'
  );
  for (const match of text.matchAll(tokenPattern)) {
    if (open === close) {
      // Symmetric delimiter (`%%`): tokens simply toggle in/out.
      if (openStart === undefined) {
        openStart = match.index;
      } else {
        ranges.push({ start: openStart, end: match.index + close.length });
        openStart = undefined;
      }
    } else if (match[0] === open) {
      openStart ??= match.index;
    } else if (openStart !== undefined) {
      ranges.push({ start: openStart, end: match.index + close.length });
      openStart = undefined;
    }
  }
  if (openStart !== undefined) {
    ranges.push({ start: openStart, end: text.length });
  }
  return ranges;
}

/** HTML comments `<!-- ... -->` (unterminated ones run to EOF). */
function htmlCommentRanges(text: string): TextRange[] {
  return toggleDelimitedRanges(text, '<!--', '-->');
}

/** Obsidian comments `%% ... %%` (unterminated ones run to EOF). */
function obsidianCommentRanges(text: string): TextRange[] {
  return toggleDelimitedRanges(text, '%%', '%%');
}

/** HTML tags including attributes: `<span title="…">`, `</div>`, `<!DOCTYPE …>`. */
function htmlTagRanges(text: string): TextRange[] {
  // A letter (or `/` after `<`) is required so prose comparisons such as
  // `a < b > c` are not mistaken for tags.
  return collectPatternRanges(
    text,
    /<\/?[a-zA-Z][^\n>]*>|<![a-zA-Z][^\n>]*>/gu
  );
}

/**
 * Bare URLs and `www.` links that are not already inside a markdown link.
 * Parentheses are part of the token (Wikipedia-style URLs), but trailing
 * closing parens that would unbalance the token - the `(see <url>)`
 * prose case - are trimmed back off.
 */
function bareUrlRanges(text: string): TextRange[] {
  const ranges: TextRange[] = [];
  const urlPattern = /(?:[a-z][a-z0-9+.-]*:\/\/|www\.)[^\s<>[\]{}|"']+/giu;
  for (const match of text.matchAll(urlPattern)) {
    const token = match[0];
    // Count parens ONCE, then trim by index arithmetic (security audit
    // S-02): recounting + re-slicing per trimmed paren is O(n^2) on
    // inputs like `http://x/` + `)`*N. Trimming only removes trailing
    // `)`, so decrementing the close count tracks the recount exactly.
    let opens = 0;
    let closes = 0;
    for (const candidate of token) {
      if (candidate === '(') {
        opens += 1;
      } else if (candidate === ')') {
        closes += 1;
      }
    }
    let end = token.length;
    while (end > 0 && token.charAt(end - 1) === ')' && closes > opens) {
      closes -= 1;
      end -= 1;
    }
    ranges.push({ start: match.index, end: match.index + end });
  }
  return ranges;
}

/**
 * Whether a whitespace-delimited token looks like a file path that must
 * never be linkified: it carries a leading marker (`/`, `./`, `../`,
 * `~/`) or has a `/` with a dotted final segment (`docs/spec.md`,
 * `github.com/user/repo`). Prose slashes (`and/or`, `A/B testing`) have
 * no dot in the final segment and stay linkable.
 */
function looksLikeFilePath(token: string): boolean {
  if (
    token.startsWith('/') ||
    token.startsWith('./') ||
    token.startsWith('../') ||
    token.startsWith('~/')
  ) {
    return true;
  }
  // The caller's token pattern requires at least one `/`, so a slash
  // always exists here (dead-code audit DC-01: the -1 guard was
  // unreachable and has been purged with its proof).
  const lastSlash = token.lastIndexOf('/');
  // Schemeless domain paths (`github.com/user/repo`): the FIRST segment
  // is domain-shaped (dotted labels with a letter TLD of 2+ chars).
  const firstSegment = token.slice(0, token.indexOf('/'));
  if (/^[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+$/u.test(firstSegment)) {
    const tld = firstSegment.slice(firstSegment.lastIndexOf('.') + 1);
    if (Array.from(tld).length >= 2 && /^\p{L}+$/u.test(tld)) {
      return true;
    }
  }
  const lastSegment = token.slice(lastSlash + 1);
  return lastSegment.includes('.');
}

/** Bare file paths (`~/src/app.ts`, `linker/liveLinker.ts`). */
function filePathRanges(text: string): TextRange[] {
  const ranges: TextRange[] = [];
  const tokenPattern = /[\p{L}\p{N}_%~+.-]+(?:\/[\p{L}\p{N}_%~+.-]+)+\/?/gu;
  for (const match of text.matchAll(tokenPattern)) {
    const token = match[0];
    if (!looksLikeFilePath(token)) {
      continue;
    }
    // No preceding-word guard needed (dead-code audit DC-02, purged):
    // the token pattern's first-segment class is a superset of the word
    // class, so a match can never start immediately after a word
    // character - matchAll would have started the token earlier.
    ranges.push({
      start: match.index,
      end: match.index + token.length,
    });
  }
  return ranges;
}

/** Hashtags (`#project`, `#café`) - linking inside one would break the tag. */
function hashtagRanges(text: string): TextRange[] {
  return collectPatternRanges(
    text,
    /(?<![\p{L}\p{N}_/])#[\p{L}\p{N}_][\p{L}\p{N}_/-]*/gu
  );
}

/**
 * Reference-style links (`[text][ref]`, `[text][]`), footnote references
 * (`[^id]`) and link reference definitions (`[ref]: destination` lines).
 * The bracketed forms use a cursor-driven linear scan (security audit
 * S-02 — same rescan pathology as markdown links; a label ends at the
 * first `]`, so a failed attempt can resume after it). The anchored
 * definition pattern stays a regex: its `^` anchor makes failed attempts
 * fail in O(1) per line, keeping it linear.
 */
function referenceLinkRanges(text: string): TextRange[] {
  const ranges: TextRange[] = [];
  let cursor = 0;
  while (cursor < text.length) {
    const open = text.indexOf('[', cursor);
    if (open === -1) {
      break;
    }
    const isFootnote = text.charAt(open + 1) === '^';
    const labelStart = open + (isFootnote ? 2 : 1);
    let labelEnd = labelStart;
    while (
      labelEnd < text.length &&
      text.charAt(labelEnd) !== ']' &&
      text.charAt(labelEnd) !== '\n'
    ) {
      labelEnd += 1;
    }
    // Both bracketed patterns require at least one label character.
    if (text.charAt(labelEnd) !== ']' || labelEnd === labelStart) {
      cursor = labelEnd + 1;
      continue;
    }
    if (isFootnote) {
      ranges.push({ start: open, end: labelEnd + 1 });
      cursor = labelEnd + 1;
      continue;
    }
    if (text.charAt(labelEnd + 1) !== '[') {
      cursor = labelEnd + 1;
      continue;
    }
    let refEnd = labelEnd + 2;
    while (
      refEnd < text.length &&
      text.charAt(refEnd) !== ']' &&
      text.charAt(refEnd) !== '\n'
    ) {
      refEnd += 1;
    }
    if (text.charAt(refEnd) !== ']') {
      cursor = labelEnd + 1;
      continue;
    }
    ranges.push({ start: open, end: refEnd + 1 });
    cursor = refEnd + 1;
  }
  // Link reference definitions only: footnote definitions (`[^id]: …`)
  // carry ordinary prose after the marker and must stay linkable.
  const definitionPattern = /^[ \t]{0,3}\[(?!\^)[^\]\n]+\]:[^\n]*/gmu;
  return [...ranges, ...collectPatternRanges(text, definitionPattern)];
}

/**
 * Inline math `$…$`. The content may neither start nor end with
 * whitespace, which keeps currency text (`$5 and $10`) from pairing up
 * into a fake math span.
 */
function inlineMathRanges(text: string): TextRange[] {
  return collectPatternRanges(text, /\$[^\s$\n](?:[^\n$]*?[^\s$\n])?\$/gu);
}

/**
 * Indented code blocks: lines starting with four spaces or a tab, but
 * only where an indented block can actually start (document start, or
 * after a blank line) and continuing while lines stay indented. An
 * indented continuation line of a paragraph is prose, not code, and
 * stays linkable - the conservative CommonMark reading.
 */
function indentedCodeRanges(text: string): TextRange[] {
  const ranges: TextRange[] = [];
  let previousIsBlankOrStart = true;
  let previousWasIndentedCode = false;
  for (const line of iterateLines(text)) {
    const isBlank = line.text.trim() === '';
    const isIndented = /^(?:\t| {4})/u.test(line.text);
    const protectedHere: boolean =
      isIndented &&
      !isBlank &&
      (previousIsBlankOrStart || previousWasIndentedCode);
    if (protectedHere) {
      ranges.push({ start: line.start, end: line.start + line.text.length });
    }
    // Only lines actually protected as code continue the block - an
    // unprotected indented paragraph continuation must not chain.
    previousWasIndentedCode = protectedHere;
    previousIsBlankOrStart = isBlank;
  }
  return ranges;
}

/** Options for {@link computeProtectedRanges}. */
export interface ProtectedRangeOptions {
  /** Also protect whole ATX heading lines (`# …` through end of line). */
  readonly skipHeadings?: boolean | undefined;
}

/** ATX heading lines, protected only when headings are skipped. */
function headingLineRanges(text: string): TextRange[] {
  return collectPatternRanges(text, /^[ \t]{0,3}#{1,6}[ \t]+[^\n]*/gmu);
}

/**
 * Computes every range where link insertion must be suppressed.
 *
 * Ranges may legitimately overlap each other (an inline-code scan inside a
 * fenced block, say); callers only test intersection, so merging is useless.
 */
export function computeProtectedRanges(
  text: string,
  options?: ProtectedRangeOptions
): TextRange[] {
  return [
    ...fencedCodeRanges(text),
    ...inlineCodeRanges(text),
    ...wikilinkRanges(text),
    ...markdownLinkRanges(text),
    ...referenceLinkRanges(text),
    ...mathBlockRanges(text),
    ...inlineMathRanges(text),
    ...htmlCommentRanges(text),
    ...obsidianCommentRanges(text),
    ...htmlTagRanges(text),
    ...bareUrlRanges(text),
    ...filePathRanges(text),
    ...hashtagRanges(text),
    ...indentedCodeRanges(text),
    ...(options?.skipHeadings === true ? headingLineRanges(text) : []),
  ];
}

/** Whether two half-open ranges share at least one character. */
export function rangesIntersect(a: TextRange, b: TextRange): boolean {
  return a.start < b.end && b.start < a.end;
}
