/** Unit tests for the structural protection scanner. */

import { describe, expect, it } from 'vitest';
import { computeProtectedRanges, rangesIntersect } from './protected-ranges';

/** Shorthand: does position fall inside ANY protected range? */
function isProtected(text: string, position: number): boolean {
  return computeProtectedRanges(text).some(
    (range) => position >= range.start && position < range.end
  );
}

describe('computeProtectedRanges', () => {
  it('protects fenced code blocks (backticks)', () => {
    const text = 'before\n```\nProject X\n```\nafter';
    const inner = text.indexOf('Project X');
    expect(isProtected(text, inner)).toBe(true);
    expect(isProtected(text, 0)).toBe(false);
  });

  it('protects tilde fences too', () => {
    const text = '~~~\nCafé\n~~~\nopen';
    expect(isProtected(text, text.indexOf('Café'))).toBe(true);
    expect(isProtected(text, text.indexOf('open'))).toBe(false);
  });

  it('does not close a ``` fence with ~~~ and vice versa', () => {
    const text = '```\nstill fenced\n~~~\nfenced too\n```';
    expect(isProtected(text, text.indexOf('fenced too'))).toBe(true);
  });

  it('protects to end of file on unterminated fence', () => {
    const text = 'ok\n```\nrest is code';
    expect(isProtected(text, text.indexOf('rest'))).toBe(true);
  });

  it('does not open a backtick fence whose info string contains a backtick', () => {
    // CommonMark: info strings of backtick fences may not contain backticks,
    // so this line is not a fence opener and the following text stays open.
    const text = '```bad`tick\nCafé\n';
    expect(isProtected(text, text.indexOf('Café'))).toBe(false);
  });

  it('opens a tilde fence whose info string contains a backtick', () => {
    const text = '~~~info`x\nCafé\n~~~\nout Café';
    expect(isProtected(text, text.indexOf('Café'))).toBe(true);
    expect(isProtected(text, text.lastIndexOf('Café'))).toBe(false);
  });

  it('counts fence indent in columns, not chars (judge R7 F1)', () => {
    // Space+tab reaches column 4: indented code, not a fence opener,
    // so the later ``` OPENS an unclosed fence over the trailing text.
    const desync = ' \t```\nCafé code\n```\ncafe';
    expect(isProtected(desync, desync.indexOf('Café code'))).toBe(true);
    expect(isProtected(desync, desync.indexOf('cafe'))).toBe(true);
    // A <=3-column indent still opens (and the fence still closes).
    const fenced = '  ```\nCafé code\n```\ncafe';
    expect(isProtected(fenced, fenced.indexOf('Café code'))).toBe(true);
    expect(isProtected(fenced, fenced.indexOf('cafe'))).toBe(false);
  });

  it('protects inline single-backtick code spans', () => {
    const text = 'see `Project X` now';
    expect(isProtected(text, text.indexOf('Project'))).toBe(true);
  });

  it('supports double-backtick delimiters containing backticks', () => {
    const text = 'see ``code with ` tick Project X`` done';
    expect(isProtected(text, text.indexOf('Project'))).toBe(true);
  });

  it('protects wikilinks entirely', () => {
    const text = 'go to [[Project X|project]] now';
    expect(isProtected(text, text.indexOf('project]]') - 2)).toBe(true);
    expect(isProtected(text, 0)).toBe(false);
  });

  it('protects to end of file on an unterminated wikilink', () => {
    const text = 'see [[Project X and more text';
    expect(isProtected(text, text.indexOf('Project'))).toBe(true);
  });

  it('ignores stray closers with no opener', () => {
    const strayWiki = 'a ]] b Café';
    expect(isProtected(strayWiki, strayWiki.indexOf('Café'))).toBe(false);
    const strayComment = 'a --> b Café';
    expect(isProtected(strayComment, strayComment.indexOf('Café'))).toBe(false);
  });

  it('protects balanced-bracket labels as one link (judge R3 R3A-02)', () => {
    const text = '[a [b] c](dest) plain Café';
    expect(isProtected(text, text.indexOf('dest'))).toBe(true);
    expect(isProtected(text, text.indexOf('plain'))).toBe(false);
    const titled = '[Café [x] y](dest) plain';
    expect(isProtected(titled, titled.indexOf('Café'))).toBe(true);
    expect(isProtected(titled, titled.indexOf('plain'))).toBe(false);
  });

  it('protects labels nested beyond the old depth cap and references (judge R4)', () => {
    const deep =
      '[a [b [c [d [e [f [g [h [i] h] g] f] e] d] c] b] a](dest) plain';
    expect(isProtected(deep, deep.indexOf('dest'))).toBe(true);
    expect(isProtected(deep, deep.indexOf('plain'))).toBe(false);
    const reference = '[Café [x] y][ref] plain';
    expect(isProtected(reference, reference.indexOf('Café'))).toBe(true);
    expect(isProtected(reference, reference.indexOf('plain'))).toBe(false);
    const escapedClose = '[a Café \\] b](dest) plain';
    expect(isProtected(escapedClose, escapedClose.indexOf('Café'))).toBe(true);
    expect(isProtected(escapedClose, escapedClose.indexOf('dest'))).toBe(true);
    expect(isProtected(escapedClose, escapedClose.indexOf('plain'))).toBe(
      false
    );
  });

  it('protects inner reference links and balanced definitions (judge R5)', () => {
    const inner = '[a [Café][r] b] plain';
    expect(isProtected(inner, inner.indexOf('Café'))).toBe(true);
    expect(isProtected(inner, inner.indexOf('plain'))).toBe(false);
    const definition = '[Café [x] y]: dest\nplain';
    expect(isProtected(definition, definition.indexOf('Café'))).toBe(true);
    expect(isProtected(definition, definition.indexOf('plain'))).toBe(false);
    const escapedDefinition = '[Café \\] [x] y]: dest\nplain';
    expect(
      isProtected(escapedDefinition, escapedDefinition.indexOf('Café'))
    ).toBe(true);
  });

  it('classifies space+tab indents by column, not chars (judge R6 T-seam)', () => {
    // 3 spaces + tab = column 4: indented code at document start.
    const codeSeam = '   \t[Café [x] y]: dest\nplain';
    expect(isProtected(codeSeam, codeSeam.indexOf('Café'))).toBe(true);
    const afterBlank = 'intro\n\n   \t[Café [x] y]: dest\nplain';
    expect(isProtected(afterBlank, afterBlank.indexOf('Café'))).toBe(true);
    // 1 space + tab = column 4 as well, but a ≤3-column mixed prefix
    // (e.g. 2 spaces = column 2) still reads as a definition.
    const definition = '  [Café [x] y]: dest\nplain';
    expect(isProtected(definition, definition.indexOf('Café'))).toBe(true);
    // Tab-led continuation line: column 4 > 3, not a definition
    // (absorbs the R6A-02 asymmetry).
    const continuation = 'intro\n\t[Café [x] y]: dest\nplain';
    expect(isProtected(continuation, continuation.indexOf('Café'))).toBe(false);
  });

  it('protects markdown links and images', () => {
    const text = 'a [label](target.md) and ![alt](img.png)';
    expect(isProtected(text, text.indexOf('label'))).toBe(true);
    expect(isProtected(text, text.indexOf('alt'))).toBe(true);
  });

  it('protects $$math$$ blocks', () => {
    const text = '$$\nE = mc^2\n$$\ndone';
    expect(isProtected(text, text.indexOf('mc^2'))).toBe(true);
  });

  it('protects HTML comments', () => {
    const text = '<!-- note: Project X -->visible';
    expect(isProtected(text, text.indexOf('Project'))).toBe(true);
    expect(isProtected(text, text.indexOf('visible'))).toBe(false);
  });

  it('leaves ordinary prose fully unprotected', () => {
    const text = 'Plain prose mentioning Project X freely.';
    expect(computeProtectedRanges(text)).toEqual([]);
  });

  it('protects bare URLs and www links', () => {
    const url = 'see https://example.com/Café-notes today';
    expect(isProtected(url, url.indexOf('Café'))).toBe(true);
    const www = 'go to www.example.com/Café now';
    expect(isProtected(www, www.indexOf('Café'))).toBe(true);
  });

  it('protects bare file paths but not prose slashes', () => {
    const path = 'open linker/liveLinker.ts please';
    expect(isProtected(path, path.indexOf('liveLinker'))).toBe(true);
    const home = 'edit ~/src/github.com/x now';
    expect(isProtected(home, home.indexOf('github'))).toBe(true);
    const prose = 'a yes/no question about Café';
    expect(isProtected(prose, prose.indexOf('Café'))).toBe(false);
  });

  it('protects HTML tag attributes but not prose comparisons', () => {
    const tagged = '<span title="Café">visible Café</span>';
    expect(isProtected(tagged, tagged.indexOf('Café'))).toBe(true);
    expect(isProtected(tagged, tagged.lastIndexOf('Café'))).toBe(false);
    const prose = 'if a < b then Café wins';
    expect(isProtected(prose, prose.indexOf('Café'))).toBe(false);
  });

  it('does not end a tag at a quoted > (judge R7 H1)', () => {
    const doubleQuoted = '<a href="x>Café"> cafe';
    expect(isProtected(doubleQuoted, doubleQuoted.indexOf('Café'))).toBe(true);
    expect(isProtected(doubleQuoted, doubleQuoted.indexOf('cafe'))).toBe(false);
    const singleQuoted = "<a href='x>Café'> cafe";
    expect(isProtected(singleQuoted, singleQuoted.indexOf('Café'))).toBe(true);
    expect(isProtected(singleQuoted, singleQuoted.indexOf('cafe'))).toBe(false);
  });

  it('protects attributes of a tag spanning lines (judge R7 H2)', () => {
    const multiline = '<a\ntitle="Café"> cafe';
    expect(isProtected(multiline, multiline.indexOf('Café'))).toBe(true);
    expect(isProtected(multiline, multiline.indexOf('cafe'))).toBe(false);
    const indented = '<a\n href="Café"> cafe';
    expect(isProtected(indented, indented.indexOf('Café'))).toBe(true);
    expect(isProtected(indented, indented.indexOf('cafe'))).toBe(false);
  });

  it('protects Obsidian %% comments%%, closed or running to EOF', () => {
    const closed = 'before %% Café hidden %% after Café';
    expect(isProtected(closed, closed.indexOf('Café'))).toBe(true);
    expect(isProtected(closed, closed.lastIndexOf('Café'))).toBe(false);
    const open = 'before %% never closed Café';
    expect(isProtected(open, open.indexOf('Café'))).toBe(true);
  });

  it('protects an unterminated HTML comment to EOF', () => {
    const text = 'ok <!-- Café rest';
    expect(isProtected(text, text.indexOf('Café'))).toBe(true);
  });

  it('protects hashtags but not heading markers', () => {
    const tagged = 'discuss #café today';
    expect(isProtected(tagged, tagged.indexOf('café'))).toBe(true);
    const heading = '# Café heading';
    expect(isProtected(heading, heading.indexOf('Café'))).toBe(false);
  });

  it('protects reference links, footnote refs and link definitions', () => {
    const ref = 'see [Café][note] now';
    expect(isProtected(ref, ref.indexOf('Café'))).toBe(true);
    const collapsed = 'see [Café][] now';
    expect(isProtected(collapsed, collapsed.indexOf('Café'))).toBe(true);
    const footnote = 'claim[^Café] done';
    expect(isProtected(footnote, footnote.indexOf('Café'))).toBe(true);
    const definition = '[note]: https://example.com/Café';
    expect(isProtected(definition, definition.indexOf('Café'))).toBe(true);
  });

  it('protects inline math but not currency pairs', () => {
    const math = 'energy $E = mc^2$ and Café';
    expect(isProtected(math, math.indexOf('mc^2'))).toBe(true);
    const currency = 'costs $5 and $10 at the Café';
    expect(isProtected(currency, currency.indexOf('Café'))).toBe(false);
  });

  it('protects heading lines only when skipHeadings is set', () => {
    const text = '# Café title\nbody Café';
    const headingPos = text.indexOf('Café');
    expect(isProtected(text, headingPos)).toBe(false);
    const ranges = computeProtectedRanges(text, { skipHeadings: true });
    expect(
      ranges.some(
        (range) => headingPos >= range.start && headingPos < range.end
      )
    ).toBe(true);
    const bodyPos = text.lastIndexOf('Café');
    expect(
      ranges.some((range) => bodyPos >= range.start && bodyPos < range.end)
    ).toBe(false);
  });

  it('counts heading indent in columns, not chars (judge R7 F1)', () => {
    // Space+tab reaches column 4: not an ATX heading, so skipHeadings
    // must not protect the line. A <=3-column prefix still is one.
    const tabbed = 'intro\n \t# Café heading\ncafe';
    const tabbedPos = tabbed.indexOf('Café');
    const tabbedRanges = computeProtectedRanges(tabbed, {
      skipHeadings: true,
    });
    expect(
      tabbedRanges.some(
        (range) => tabbedPos >= range.start && tabbedPos < range.end
      )
    ).toBe(false);
    const spaced = 'intro\n  # Café heading\ncafe';
    const spacedPos = spaced.indexOf('Café');
    const spacedRanges = computeProtectedRanges(spaced, {
      skipHeadings: true,
    });
    expect(
      spacedRanges.some(
        (range) => spacedPos >= range.start && spacedPos < range.end
      )
    ).toBe(true);
  });

  it('does not close a long fence with a shorter fence line', () => {
    const text = '````\n```\nProject X inside\n````\nout Project X';
    expect(isProtected(text, text.indexOf('Project X'))).toBe(true);
    expect(isProtected(text, text.lastIndexOf('Project X'))).toBe(false);
  });

  it('does not close a fence on an info-string line', () => {
    const text = '```\ncode\n```md\nProject X still code\n```\nProject X out';
    expect(isProtected(text, text.indexOf('Project X still'))).toBe(true);
    expect(isProtected(text, text.lastIndexOf('Project X'))).toBe(false);
  });

  it('protects parenthesised bare URLs but trims prose closers', () => {
    const wiki =
      'see https://en.wikipedia.org/wiki/PC_Tools_(Central_Point_Software) end';
    expect(isProtected(wiki, wiki.indexOf('Central_Point'))).toBe(true);
    const prose = '(see https://example.com/Café)';
    expect(isProtected(prose, prose.indexOf('Café'))).toBe(true);
    expect(isProtected(prose, prose.lastIndexOf(')'))).toBe(false);
  });

  it('protects schemeless domain paths and accented file paths', () => {
    const domain = 'mirror at github.com/user/repo today';
    expect(isProtected(domain, domain.indexOf('repo'))).toBe(true);
    const accented = 'open docs/café.md now';
    expect(isProtected(accented, accented.indexOf('café'))).toBe(true);
    expect(computeProtectedRanges('a yes/no question')).toEqual([]);
  });

  it('handles file-path edges at offset 0 and numeric TLDs (T-15)', () => {
    const atStart = 'docs/café.md is open';
    expect(isProtected(atStart, atStart.indexOf('café'))).toBe(true);
    // Numeric or one-letter "TLDs" are not domains; no dot in the last
    // segment either, so these tokens stay linkable prose.
    const numeric = 'see example.123/notes here';
    expect(isProtected(numeric, numeric.indexOf('notes'))).toBe(false);
    const shortTld = 'a.b/notes here';
    expect(isProtected(shortTld, shortTld.indexOf('notes'))).toBe(false);
  });

  it('leaves footnote definition prose linkable', () => {
    const text = 'claim[^1]\n\n[^1]: Meeting at noon with Café';
    expect(isProtected(text, text.indexOf('Meeting'))).toBe(false);
    expect(isProtected(text, text.indexOf('Café'))).toBe(false);
    expect(isProtected(text, text.indexOf('[^1]'))).toBe(true);
  });

  it('protects underscore paths and CRLF fences', () => {
    const underscored = 'open docs/my_file.md now';
    expect(isProtected(underscored, underscored.indexOf('my_file'))).toBe(true);
    const crlf = '```\r\nProject X code\r\n```\r\nout Project X\r\n';
    expect(isProtected(crlf, crlf.indexOf('Project X code'))).toBe(true);
    expect(isProtected(crlf, crlf.lastIndexOf('Project X'))).toBe(false);
  });

  it('does not chain indented protection through unprotected continuations', () => {
    const prose =
      'some paragraph\n    continuation one Project X\n    continuation two Project X';
    expect(isProtected(prose, prose.indexOf('Project X'))).toBe(false);
    expect(isProtected(prose, prose.lastIndexOf('Project X'))).toBe(false);
  });

  it('protects indented code blocks but not paragraph continuations', () => {
    const code =
      'intro\n\n    Project X = 42\n    other_code()\n\nprose Project X';
    expect(isProtected(code, code.indexOf('Project X ='))).toBe(true);
    expect(isProtected(code, code.lastIndexOf('Project X'))).toBe(false);
    const prose = 'some paragraph\n    Project X continues here';
    expect(isProtected(prose, prose.indexOf('Project X'))).toBe(false);
  });

  it('matches markdown links with nested brackets via the cursor scan (S-02)', () => {
    const nested = '[[a](b) and Café';
    expect(isProtected(nested, nested.indexOf('a]'))).toBe(true);
    const inner = '[a [b](c) and Café';
    expect(isProtected(inner, inner.indexOf('[b]'))).toBe(true);
    const noTarget = '[a](unclosed Café';
    expect(isProtected(noTarget, noTarget.indexOf('Café'))).toBe(false);
    const notALink = '[a] plain Café';
    expect(isProtected(notALink, notALink.indexOf('Café'))).toBe(false);
  });

  it('matches reference links and footnotes via the cursor scan (S-02)', () => {
    const ref = '[text][ref] and Café';
    expect(isProtected(ref, ref.indexOf('text'))).toBe(true);
    const foot = '[^id] and Café';
    expect(isProtected(foot, foot.indexOf('id'))).toBe(true);
    expect(isProtected(foot, foot.indexOf('Café'))).toBe(false);
    // Footnote DEFINITIONS carry prose: only the marker is protected.
    const footDef = '[^id]: Café prose here';
    expect(isProtected(footDef, footDef.indexOf('Café'))).toBe(false);
  });

  it('trims only the unbalanced trailing parens of bare URLs (S-02)', () => {
    const text = '(see https://example.com/a(b)) rest';
    expect(isProtected(text, text.indexOf('a(b'))).toBe(true);
    expect(isProtected(text, text.lastIndexOf(')'))).toBe(false);
  });

  it('scans pathological bracket runs in linear time (S-02)', () => {
    // The regex scanners this replaced needed ~18s at 200k chars; the
    // cursor scans finish in milliseconds. Generous bound on purpose:
    // this guards the complexity class, not the constant.
    const started = performance.now();
    // The run is one unterminated wikilink opener, protected to EOF.
    expect(computeProtectedRanges('['.repeat(200_000))).toEqual([
      { start: 0, end: 200_000 },
    ]);
    expect(performance.now() - started).toBeLessThan(2000);
  });

  it('trims pathological URL paren runs in linear time (S-02)', () => {
    const text = 'http://x/' + ')'.repeat(100_000);
    const started = performance.now();
    const ranges = computeProtectedRanges(text);
    expect(performance.now() - started).toBeLessThan(2000);
    // Every paren is unbalanced and trimmed: only the URL stem remains.
    expect(ranges).toContainEqual({ start: 0, end: 9 });
  });
});

describe('rangesIntersect', () => {
  it('detects overlap and adjacency correctly', () => {
    expect(rangesIntersect({ start: 0, end: 5 }, { start: 4, end: 9 })).toBe(
      true
    );
    expect(rangesIntersect({ start: 0, end: 5 }, { start: 5, end: 9 })).toBe(
      false
    );
  });
});
