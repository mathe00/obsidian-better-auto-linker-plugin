/**
 * Integration tests for the full note pipeline - the behaviors promised to
 * users, verified end to end against realistic note fixtures.
 */

import { describe, expect, it } from 'vitest';
import {
  duplicateTitlesOf,
  groupEntriesByTitle,
  processNoteContent,
  type NoteIndexEntry,
} from './auto-linker';
import { createDefaultSettings } from '../types';
import { prepareTitleIndex, surfaceKey } from './matcher';

const INDEX: NoteIndexEntry[] = [
  { title: 'Machine Learning', path: 'AI/Machine Learning.md' },
  { title: 'Café', path: 'Places/Café.md' },
  { title: 'Project X', path: 'Work/Project X.md' },
  { title: 'Zettelkasten', path: 'Methods/Zettelkasten.md' },
];

function run(content: string, selfTitle?: string) {
  return processNoteContent({
    content,
    entries: INDEX,
    settings: createDefaultSettings(),
    ...(selfTitle === undefined ? {} : { selfTitle }),
  });
}

describe('processNoteContent', () => {
  it('creates piped wikilinks and preserves surrounding punctuation', () => {
    const result = run('I wrote about machine learning, and more.');
    expect(result.content).toBe(
      'I wrote about [[Machine Learning|machine learning]], and more.'
    );
    expect(result.linksCreated).toBe(1);
    expect(result.changed).toBe(true);
  });

  it('preserves frontmatter untouched, including accents inside it', () => {
    const content =
      '---\ntags: [café, project-x]\n---\nTalk about Project X today.';
    const result = run(content);
    expect(
      result.content.startsWith('---\ntags: [café, project-x]\n---\n')
    ).toBe(true);
    expect(result.content.endsWith('Talk about [[Project X]] today.')).toBe(
      true
    );
  });

  it('never touches fenced code blocks', () => {
    const content =
      '```\nmachine learning pseudo-code\n```\nbut Zettelkasten ok.';
    const result = run(content);
    expect(result.content).toBe(
      '```\nmachine learning pseudo-code\n```\nbut [[Zettelkasten]] ok.'
    );
  });

  it('never touches inline code', () => {
    const result = run('use `Project X config` at work');
    expect(result.changed).toBe(false);
  });

  it('never touches existing wikilinks', () => {
    const result = run('already linked: [[Project X]] plus [[Project X|work]]');
    expect(result.changed).toBe(false);
  });

  it('never touches existing markdown links', () => {
    const result = run('[Project X docs](Work/Project%20X.md)');
    expect(result.changed).toBe(false);
  });

  it('reports zero changes when nothing matches', () => {
    const result = run('nothing relevant in here');
    expect(result).toEqual({
      content: 'nothing relevant in here',
      changed: false,
      linksCreated: 0,
      details: [],
      optedOut: false,
    });
  });

  it('creates several links in one pass, longest title first', () => {
    const result = run('machine learning powers Project X and zettelkasten.');
    expect(result.linksCreated).toBe(3);
    expect(result.content).toBe(
      '[[Machine Learning|machine learning]] powers [[Project X]] and [[Zettelkasten|zettelkasten]].'
    );
  });

  it('skips self references by default', () => {
    const result = run('this note is called Café and talks about café', 'Café');
    expect(result.changed).toBe(false);
  });

  it('honors accent-insensitive matching through emoji-adjacent text', () => {
    const result = run('☕ cafe time');
    expect(result.content).toBe('☕ [[Café|cafe]] time');
  });

  it('does not link partial words', () => {
    const result = run('the cafetieria is closed');
    expect(result.changed).toBe(false);
  });

  it('links frontmatter aliases to the canonical title', () => {
    const entries: NoteIndexEntry[] = [
      { title: 'Café', path: 'Places/Café.md', aliases: ['Coffeehouse'] },
    ];
    const result = processNoteContent({
      content: 'the coffeehouse is quiet',
      entries,
      settings: createDefaultSettings(),
    });
    expect(result.content).toBe('the [[Café|coffeehouse]] is quiet');
  });

  it('ignores aliases when includeAliases is off', () => {
    const entries: NoteIndexEntry[] = [
      { title: 'Café', path: 'Places/Café.md', aliases: ['Coffeehouse'] },
    ];
    const result = processNoteContent({
      content: 'the coffeehouse is quiet',
      entries,
      settings: { ...createDefaultSettings(), includeAliases: false },
    });
    expect(result.changed).toBe(false);
  });

  it('counts existing links as the first occurrence (S1)', () => {
    const settings = {
      ...createDefaultSettings(),
      firstOccurrenceOnly: true,
    };
    // Already linked via wikilink: plain mention stays plain.
    const wikilinked = processNoteContent({
      content: 'see [[Café]] and the cafe again',
      entries: INDEX,
      settings,
    });
    expect(wikilinked.changed).toBe(false);
    // Already linked via an alias wikilink.
    const aliased = processNoteContent({
      content: 'see [[Café|coffeehouse]] and the cafe again',
      entries: INDEX,
      settings,
    });
    expect(aliased.changed).toBe(false);
    // Already linked via a percent-encoded markdown target.
    const markdown = processNoteContent({
      content: 'see [the place](Places/Caf%C3%A9.md) and the cafe again',
      entries: INDEX,
      settings,
    });
    expect(markdown.changed).toBe(false);
    // A link inside a code fence teaches nothing: plain mention links.
    const inCode = processNoteContent({
      content: '```\n[[Café]]\n```\nthe cafe again',
      entries: INDEX,
      settings,
    });
    expect(inCode.content).toBe('```\n[[Café]]\n```\nthe [[Café|cafe]] again');
    // An existing link to a DIFFERENT title does not block this one.
    const other = processNoteContent({
      content: 'see [[Project X]] and the cafe',
      entries: INDEX,
      settings,
    });
    expect(other.content).toBe('see [[Project X]] and the [[Café|cafe]]');
    // Without the setting, existing links do not suppress anything.
    const off = processNoteContent({
      content: 'see [[Café]] and the cafe again',
      entries: INDEX,
      settings: createDefaultSettings(),
    });
    expect(off.content).toBe('see [[Café]] and the [[Café|cafe]] again');
  });

  it('ignores links in indented tilde fences for first-occurrence (judge R1 D1)', () => {
    const result = processNoteContent({
      content: '  ~~~\n[[Café]] in indented fence\n  ~~~\nplain cafe here',
      entries: INDEX,
      settings: {
        ...createDefaultSettings(),
        firstOccurrenceOnly: true,
      },
    });
    expect(result.content).toBe(
      '  ~~~\n[[Café]] in indented fence\n  ~~~\nplain [[Café|cafe]] here'
    );
  });

  it('counts angle-bracket markdown destinations, never partial space targets (judge R1 D2)', () => {
    const entries: NoteIndexEntry[] = [
      { title: 'Tea', path: 'Tea.md' },
      { title: 'Tea House', path: 'Places/Tea House.md' },
    ];
    const settings = {
      ...createDefaultSettings(),
      firstOccurrenceOnly: true,
    };
    // Valid <…> destination to Tea House suppresses Tea House mentions.
    const angled = processNoteContent({
      content: '[see](<Places/Tea House.md>) and Tea House again',
      entries,
      settings,
    });
    expect(angled.changed).toBe(false);
    // Unencoded space target is not a valid link: no bogus 'tea' key,
    // the legitimate first Tea mention still links.
    const spaced = processNoteContent({
      content: '[see](Places/Tea House.md) and Tea here',
      entries,
      settings,
    });
    expect(spaced.linksCreated).toBe(1);
    expect(spaced.content).toBe('[see](Places/Tea House.md) and [[Tea]] here');
  });

  it('counts alias-target links and spares other-copy mentions (judge R1 D3)', () => {
    const settings = {
      ...createDefaultSettings(),
      firstOccurrenceOnly: true,
    };
    // [[coffeehouse]] resolves to Café via its frontmatter alias.
    const aliased = processNoteContent({
      content: 'see [[coffeehouse]] and the coffeehouse again',
      entries: [
        { title: 'Café', path: 'Places/Café.md', aliases: ['coffeehouse'] },
      ],
      settings: { ...settings, includeAliases: true },
    });
    expect(aliased.changed).toBe(false);
    // A link to B/Café does not suppress a mention resolving to A/Café.
    const entries: NoteIndexEntry[] = [
      { title: 'Café', path: 'A/Café.md' },
      { title: 'Café', path: 'B/Café.md' },
    ];
    const otherCopy = processNoteContent({
      content: 'see [[B/Café]] and the cafe again',
      entries,
      settings,
      sourcePath: 'A/Note.md',
    });
    expect(otherCopy.content).toBe(
      'see [[B/Café]] and the [[A/Café|cafe]] again'
    );
  });

  it('skips whitespace-only learned aliases at term build (coverage)', () => {
    const result = processNoteContent({
      content: 'the coffeehouse is quiet',
      entries: [
        { title: 'Café', path: 'Places/Café.md', learnedAliases: ['  '] },
      ],
      settings: createDefaultSettings(),
    });
    expect(result.changed).toBe(false);
  });

  it('resolves existing links through case-variant folder paths (coverage)', () => {
    const entries: NoteIndexEntry[] = [
      { title: 'Café', path: 'a/Café.md' },
      { title: 'Café', path: 'A/Café.md' },
    ];
    const result = processNoteContent({
      content: 'see [[a/café]] and the cafe again',
      entries,
      settings: {
        ...createDefaultSettings(),
        firstOccurrenceOnly: true,
      },
      sourcePath: 'A/Note.md',
    });
    // [[a/café]] resolves (case-insensitively) to a/Café.md, while the
    // plain mention resolves same-folder to A/Café.md - both link.
    expect(result.content).toBe('see [[a/café]] and the [[A/Café|cafe]] again');
  });

  it('ignores empty wikilink targets and unknown targets (coverage)', () => {
    const settings = {
      ...createDefaultSettings(),
      firstOccurrenceOnly: true,
    };
    const empty = processNoteContent({
      content: '[[ ]] and the cafe again',
      entries: INDEX,
      settings,
    });
    expect(empty.content).toBe('[[ ]] and the [[Café|cafe]] again');
    const unknown = processNoteContent({
      content: 'see [[Nowhere]] and the cafe again',
      entries: INDEX,
      settings,
    });
    expect(unknown.content).toBe('see [[Nowhere]] and the [[Café|cafe]] again');
  });

  it('resolves bare existing links same-folder-first among duplicates (coverage)', () => {
    const entries: NoteIndexEntry[] = [
      { title: 'Café', path: 'A/Café.md' },
      { title: 'Café', path: 'B/Café.md' },
    ];
    const settings = {
      ...createDefaultSettings(),
      firstOccurrenceOnly: true,
    };
    // Source in A: bare [[Café]] already links A/Café - suppressed.
    const inA = processNoteContent({
      content: 'see [[Café]] and the cafe again',
      entries,
      settings,
      sourcePath: 'A/Note.md',
    });
    expect(inA.changed).toBe(false);
    // Source in C (no Café copy there): bare [[Café]] resolves to the
    // first copy by path order - still suppressed.
    const inC = processNoteContent({
      content: 'see [[Café]] and the cafe again',
      entries,
      settings,
      sourcePath: 'C/Note.md',
    });
    expect(inC.changed).toBe(false);
    // No source path at all: first copy by path order.
    const noSource = processNoteContent({
      content: 'see [[Café]] and the cafe again',
      entries,
      settings,
    });
    expect(noSource.changed).toBe(false);
  });

  it('ignores markdown links inside code fences for first-occurrence (coverage)', () => {
    const result = processNoteContent({
      content: '```\n[x](Places/Café.md)\n```\nthe cafe again',
      entries: INDEX,
      settings: {
        ...createDefaultSettings(),
        firstOccurrenceOnly: true,
      },
    });
    expect(result.content).toBe(
      '```\n[x](Places/Café.md)\n```\nthe [[Café|cafe]] again'
    );
  });

  it('falls back to title resolution for orphan owners (coverage)', () => {
    const prepared = prepareTitleIndex(
      [
        {
          term: 'Setup',
          title: 'Index',
          section: 'Setup',
          ownerPath: 'Ghost/Index.md',
        },
        { term: 'Ghost', title: 'Ghost', ownerPath: 'Ghost.md' },
      ],
      { ignoreAccents: true, minimumTitleLength: 2 }
    );
    const result = processNoteContent({
      content: 'setup and Ghost and Ghost again',
      entries: [{ title: 'Index', path: 'A/Index.md' }],
      settings: {
        ...createDefaultSettings(),
        includeSectionLinks: true,
        firstOccurrenceOnly: true,
      },
      preparedIndex: prepared,
    });
    expect(result.content).toBe(
      '[[Index#Setup|setup]] and [[Ghost]] and Ghost again'
    );
  });

  it('scans crafted single-line bodies in linear time (security R2-02)', () => {
    const settings = {
      ...createDefaultSettings(),
      firstOccurrenceOnly: true,
    };
    // Sizes chosen so the linear scans finish in milliseconds even
    // under coverage instrumentation, while the old quadratic
    // regex rescans needed seconds at 100KB (security R2-02 repro).
    const hostileWikilinks = '['.repeat(20_000) + ']] cafe here';
    const startWiki = performance.now();
    const wikiResult = processNoteContent({
      content: hostileWikilinks,
      entries: INDEX,
      settings,
    });
    const wikiMs = performance.now() - startWiki;
    expect(wikiMs).toBeLessThan(2500);
    expect(wikiResult.content).toContain('[[Café|cafe]]');
    const hostileMarkdown = '[x]('.repeat(6_000) + ' cafe here';
    const startMd = performance.now();
    const mdResult = processNoteContent({
      content: hostileMarkdown,
      entries: INDEX,
      settings,
    });
    const mdMs = performance.now() - startMd;
    expect(mdMs).toBeLessThan(2500);
    expect(mdResult.content).toContain('[[Café|cafe]]');
    // Many SUCCESSFUL opens per line (judge R2 R2A-04): per-open
    // end-of-line lookahead must stay cached, not rescan per open.
    const startManyWiki = performance.now();
    const manyWiki = processNoteContent({
      content: '[[x]] '.repeat(20_000) + 'cafe here',
      entries: INDEX,
      settings,
    });
    expect(performance.now() - startManyWiki).toBeLessThan(2500);
    expect(manyWiki.content).toContain('[[Café|cafe]]');
    const startManyMd = performance.now();
    const manyMd = processNoteContent({
      content: '[a](b) '.repeat(6_000) + 'cafe here',
      entries: INDEX,
      settings,
    });
    expect(performance.now() - startManyMd).toBeLessThan(2500);
    expect(manyMd.content).toContain('[[Café|cafe]]');
    // Angle attempts nested to a single far '>' (judge R4 S1):
    // each failed candidate must not rescan to the same '>'.
    const startAngle = performance.now();
    const nestedAngle = processNoteContent({
      content: '[x](<a [y](<b '.repeat(4000) + '> cafe here',
      entries: INDEX,
      settings,
    });
    expect(performance.now() - startAngle).toBeLessThan(2500);
    expect(nestedAngle.content).toContain('[[Café|cafe]]');
    // HTML-tag flood with no '>' anywhere (judge R6 R6A-01): the tag
    // scanner must not rescan to end-of-line per '<'.
    const startHtml = performance.now();
    const htmlFlood = processNoteContent({
      content: '<a '.repeat(16_000) + 'cafe here',
      entries: INDEX,
      settings: createDefaultSettings(),
    });
    expect(performance.now() - startHtml).toBeLessThan(2500);
    expect(htmlFlood.content).toContain('[[Café|cafe]]');
  });

  it('covers linear-scan edge branches for existing links (coverage)', () => {
    const settings = {
      ...createDefaultSettings(),
      firstOccurrenceOnly: true,
    };
    // Overlapping excluded ranges (block+inline math share a start;
    // inline code inside a fence merges) + markdown link counted.
    const merged = processNoteContent({
      content: '$$x$$ ```\n`code`\n``` [see](Places/Café.md) cafe',
      entries: INDEX,
      settings,
    });
    expect(merged.changed).toBe(false);
    // Existing link before any excluded range (binary-search miss).
    const before = processNoteContent({
      content: '[[Café]] ```\ncode\n``` cafe',
      entries: INDEX,
      settings,
    });
    expect(before.changed).toBe(false);
    // Unterminated wikilink line is skipped; the closed link on the
    // next line still counts.
    const unterminated = processNoteContent({
      content: '[[oops cafe\n[[Café]] cafe',
      entries: INDEX,
      settings,
    });
    expect(unterminated.changed).toBe(false);
    // Angle destination without '>' on the line: not a link.
    const badAngle = processNoteContent({
      content: '[see](<Places/Café.md) cafe',
      entries: INDEX,
      settings,
    });
    expect(badAngle.content).toBe('[see](<Places/Café.md) [[Café|cafe]]');
    // Destination running to end-of-line without ')': not a link.
    const destEol = processNoteContent({
      content: 'cafe [see](Places/Café.md',
      entries: INDEX,
      settings,
    });
    expect(destEol.content).toBe('[[Café|cafe]] [see](Places/Café.md');
    // Quoted markdown titles (both quote styles) still count.
    const doubleQuoted = processNoteContent({
      content: '[see](Places/Café.md "the place") cafe',
      entries: INDEX,
      settings,
    });
    expect(doubleQuoted.changed).toBe(false);
    const singleQuoted = processNoteContent({
      content: "[see](Places/Café.md 'the place') cafe",
      entries: INDEX,
      settings,
    });
    expect(singleQuoted.changed).toBe(false);
    // Unterminated quoted title: not a countable link.
    const badQuote = processNoteContent({
      content: '[see](Places/Café.md "unterminated) cafe',
      entries: INDEX,
      settings,
    });
    expect(badQuote.content).toBe(
      '[see](Places/Café.md "unterminated) [[Café|cafe]]'
    );
  });

  it('drops learned surfaces taught by case-variant copies (judge R2 R2A-02)', () => {
    const entries: NoteIndexEntry[] = [
      { title: 'Index', path: 'A/Index.md', learnedAliases: ['brew'] },
      { title: 'index', path: 'b/index.md', learnedAliases: ['brew'] },
    ];
    const result = processNoteContent({
      content: 'brew here',
      entries,
      settings: createDefaultSettings(),
      sourcePath: 'b/Note.md',
    });
    expect(result.changed).toBe(false);
  });

  it('counts a valid link after a broken angle destination (judge R2 R2A-03)', () => {
    const settings = {
      ...createDefaultSettings(),
      firstOccurrenceOnly: true,
    };
    const result = processNoteContent({
      content: '[x](<broken [y](Places/Café.md)\nthe cafe again',
      entries: INDEX,
      settings,
    });
    expect(result.changed).toBe(false);
  });

  it('retries after a broken angle destination to a nested valid link (judge R3 R3A-01)', () => {
    const settings = {
      ...createDefaultSettings(),
      firstOccurrenceOnly: true,
    };
    const result = processNoteContent({
      content: '[x](<broken [y](<Places/Café.md>) cafe',
      entries: INDEX,
      settings,
    });
    expect(result.changed).toBe(false);
  });

  it('does not linkify inside balanced-bracket link labels (judge R3 R3A-02)', () => {
    const settings = createDefaultSettings();
    const inLabel = processNoteContent({
      content: '[Café [x] y](dest) plain',
      entries: INDEX,
      settings,
    });
    expect(inLabel.changed).toBe(false);
    const inDest = processNoteContent({
      content: '[a [b] c](Café) plain cafe',
      entries: INDEX,
      settings,
    });
    expect(inDest.content).toBe('[a [b] c](Café) plain [[Café|cafe]]');
  });

  it('scans many matches on one line in linear time (judge R3 T2)', () => {
    const start = performance.now();
    const result = processNoteContent({
      content: 'cafe '.repeat(20_000),
      entries: INDEX,
      settings: createDefaultSettings(),
    });
    expect(performance.now() - start).toBeLessThan(2500);
    expect(result.linksCreated).toBe(20_000);
  });

  it('retries nested brackets inside failed destinations (judge R4)', () => {
    const settings = {
      ...createDefaultSettings(),
      firstOccurrenceOnly: true,
    };
    // Non-angle token containing a nested valid link (R4A-02).
    const tokenNested = processNoteContent({
      content: '[x](bad[y](Places/Café.md) cafe',
      entries: INDEX,
      settings,
    });
    expect(tokenNested.changed).toBe(false);
    // Broken double-quoted title must not kill a later valid
    // single-quoted title on the same line (S3).
    const quoteConflation = processNoteContent({
      content: `[a](dest "oops) [b](Places/Café.md 't') cafe`,
      entries: INDEX,
      settings,
    });
    expect(quoteConflation.changed).toBe(false);
    // Escaped \[ in an angle destination is filename text, not a
    // nested link: the outer destination owns the '>' (R4A-06).
    const escapedAngle = processNoteContent({
      content: '[x](<a \\[y](Work/Other.md) > other',
      entries: [{ title: 'Other', path: 'Work/Other.md' }],
      settings,
    });
    expect(escapedAngle.content).toBe(
      '[x](<a \\[y](Work/Other.md) > [[Other|other]]'
    );
  });

  it('visits intermediate valid links after a broken angle attempt (judge R5 A)', () => {
    const settings = {
      ...createDefaultSettings(),
      firstOccurrenceOnly: true,
    };
    const entries: NoteIndexEntry[] = [
      ...INDEX,
      { title: 'Other', path: 'Work/Other.md' },
    ];
    const intermediate = processNoteContent({
      content: '[x](<a [y](Places/Café.md) [z > cafe',
      entries,
      settings,
    });
    expect(intermediate.changed).toBe(false);
    const twoTargets = processNoteContent({
      content: '[x](<a [y](Places/Café.md) [w](Work/Other.md) > cafe other',
      entries,
      settings,
    });
    expect(twoTargets.changed).toBe(false);
  });

  it('counts an existing section link as the first occurrence (S1)', () => {
    const entries: NoteIndexEntry[] = [
      { title: 'Project', path: 'Work/Project.md', headings: ['Setup'] },
    ];
    const result = processNoteContent({
      content: 'see [[Project#Setup|setup]] and the setup again',
      entries,
      settings: {
        ...createDefaultSettings(),
        firstOccurrenceOnly: true,
        includeSectionLinks: true,
      },
    });
    expect(result.changed).toBe(false);
  });

  it('links learned aliases to the canonical title by default (H1)', () => {
    const entries: NoteIndexEntry[] = [
      {
        title: 'Café',
        path: 'Places/Café.md',
        learnedAliases: ['coffeehouse'],
      },
    ];
    const result = processNoteContent({
      content: 'the coffeehouse is quiet',
      entries,
      settings: createDefaultSettings(),
    });
    expect(result.content).toBe('the [[Café|coffeehouse]] is quiet');
  });

  it('ignores learned aliases when includeLearnedAliases is off', () => {
    const entries: NoteIndexEntry[] = [
      {
        title: 'Café',
        path: 'Places/Café.md',
        learnedAliases: ['coffeehouse'],
      },
    ];
    const result = processNoteContent({
      content: 'the coffeehouse is quiet',
      entries,
      settings: { ...createDefaultSettings(), includeLearnedAliases: false },
    });
    expect(result.changed).toBe(false);
  });

  it('keeps learned aliases when frontmatter aliases are off (own toggle)', () => {
    const entries: NoteIndexEntry[] = [
      {
        title: 'Café',
        path: 'Places/Café.md',
        aliases: ['Coffeehouse'],
        learnedAliases: ['brew spot'],
      },
    ];
    const result = processNoteContent({
      content: 'the brew spot and coffeehouse',
      entries,
      settings: { ...createDefaultSettings(), includeAliases: false },
    });
    expect(result.content).toBe('the [[Café|brew spot]] and coffeehouse');
  });

  it('prefers an exact title over another note learned alias claiming it', () => {
    const entries: NoteIndexEntry[] = [
      { title: 'Project', path: 'A/Project.md' },
      { title: 'Other', path: 'B/Other.md', learnedAliases: ['Project'] },
    ];
    const result = processNoteContent({
      content: 'the Project plan',
      entries,
      settings: createDefaultSettings(),
    });
    expect(result.content).toBe('the [[Project]] plan');
  });

  it('prefers a frontmatter alias over a learned alias claiming the surface', () => {
    const entries: NoteIndexEntry[] = [
      { title: 'Café', path: 'Places/Café.md', aliases: ['coffeehouse'] },
      {
        title: 'Tea House',
        path: 'Places/Tea House.md',
        learnedAliases: ['coffeehouse'],
      },
    ];
    const result = processNoteContent({
      content: 'the coffeehouse is quiet',
      entries,
      settings: createDefaultSettings(),
    });
    expect(result.content).toBe('the [[Café|coffeehouse]] is quiet');
  });

  it('applies minimumTitleLength and ignoredTitles to learned aliases', () => {
    const entries: NoteIndexEntry[] = [
      { title: 'Café', path: 'Places/Café.md', learnedAliases: ['go'] },
    ];
    const tooShort = processNoteContent({
      content: 'go there now',
      entries,
      settings: { ...createDefaultSettings(), minimumTitleLength: 3 },
    });
    expect(tooShort.changed).toBe(false);
    const ignored = processNoteContent({
      content: 'go there now',
      entries,
      settings: {
        ...createDefaultSettings(),
        ignoredTitles: ['go'],
      },
    });
    expect(ignored.changed).toBe(false);
  });

  it('skips learned aliases inside the note itself (self-reference)', () => {
    const entries: NoteIndexEntry[] = [
      {
        title: 'Café',
        path: 'Places/Café.md',
        learnedAliases: ['coffeehouse'],
      },
    ];
    const result = processNoteContent({
      content: 'welcome to the coffeehouse',
      entries,
      settings: createDefaultSettings(),
      selfTitle: 'Café',
    });
    expect(result.changed).toBe(false);
  });

  it('links section names to heading targets when includeSectionLinks is on (H2)', () => {
    const entries: NoteIndexEntry[] = [
      { title: 'Project', path: 'Work/Project.md', headings: ['Setup'] },
    ];
    const result = processNoteContent({
      content: 'read the setup part first',
      entries,
      settings: { ...createDefaultSettings(), includeSectionLinks: true },
    });
    expect(result.content).toBe('read the [[Project#Setup|setup]] part first');
    expect(result.details[0]?.section).toBe('Setup');
    expect(result.details[0]?.title).toBe('Project');
  });

  it('does not link section names by default (toggle off)', () => {
    const entries: NoteIndexEntry[] = [
      { title: 'Project', path: 'Work/Project.md', headings: ['Setup'] },
    ];
    const result = processNoteContent({
      content: 'read the setup part first',
      entries,
      settings: createDefaultSettings(),
    });
    expect(result.changed).toBe(false);
  });

  it('renders section links in all three syntaxes end to end', () => {
    const entries: NoteIndexEntry[] = [
      { title: 'Café', path: 'Places/Café.md', headings: ['Menu du jour'] },
    ];
    const content = 'see the menu du jour today';
    const markdown = processNoteContent({
      content,
      entries,
      settings: {
        ...createDefaultSettings(),
        includeSectionLinks: true,
        linkType: 'markdown',
      },
    });
    expect(markdown.content).toBe(
      'see the [menu du jour](Places/Caf%C3%A9.md#Menu%20du%20jour) today'
    );
    const simple = processNoteContent({
      content,
      entries,
      settings: {
        ...createDefaultSettings(),
        includeSectionLinks: true,
        linkType: 'simple-wikilink',
      },
    });
    expect(simple.content).toBe(
      'see the [[Café#Menu du jour|menu du jour]] today'
    );
  });

  it('never links an ambiguous heading shared by several notes (unique-only)', () => {
    const entries: NoteIndexEntry[] = [
      { title: 'Alpha', path: 'A/Alpha.md', headings: ['Introduction'] },
      { title: 'Beta', path: 'B/Beta.md', headings: ['Introduction'] },
    ];
    const result = processNoteContent({
      content: 'the Introduction explains it',
      entries,
      settings: { ...createDefaultSettings(), includeSectionLinks: true },
    });
    expect(result.changed).toBe(false);
  });

  it('prefers an exact title over a section term claiming the same text', () => {
    const entries: NoteIndexEntry[] = [
      { title: 'Setup', path: 'Guides/Setup.md' },
      { title: 'Project', path: 'Work/Project.md', headings: ['Setup'] },
    ];
    const result = processNoteContent({
      content: 'read the Setup guide',
      entries,
      settings: { ...createDefaultSettings(), includeSectionLinks: true },
    });
    expect(result.content).toBe('read the [[Setup]] guide');
  });

  it('skips its own sections when skipSelfReferences is on', () => {
    const entries: NoteIndexEntry[] = [
      { title: 'Project', path: 'Work/Project.md', headings: ['Setup'] },
    ];
    const result = processNoteContent({
      content: 'this setup section below',
      entries,
      settings: { ...createDefaultSettings(), includeSectionLinks: true },
      selfTitle: 'Project',
      sourcePath: 'Work/Project.md',
    });
    expect(result.changed).toBe(false);
  });

  it('keeps section links out of heading lines when skipHeadings is on', () => {
    const entries: NoteIndexEntry[] = [
      { title: 'Project', path: 'Work/Project.md', headings: ['Setup'] },
    ];
    const result = processNoteContent({
      content: '# Setup\nread the setup part',
      entries,
      settings: {
        ...createDefaultSettings(),
        includeSectionLinks: true,
        skipHeadings: true,
      },
    });
    expect(result.content).toBe(
      '# Setup\nread the [[Project#Setup|setup]] part'
    );
  });

  it('targets the heading-owning copy among duplicate basenames (judge R1 F2)', () => {
    const entries: NoteIndexEntry[] = [
      { title: 'Index', path: 'A/Index.md', headings: ['Setup'] },
      { title: 'Index', path: 'B/Index.md', headings: [] },
    ];
    const settings = {
      ...createDefaultSettings(),
      includeSectionLinks: true,
    };
    // Thesis repro: source in B must NOT emit [[B/Index#Setup|setup]]
    // (Setup does not exist in B/Index) - the owning copy wins.
    const fromB = processNoteContent({
      content: 'read the setup part',
      entries,
      settings,
      sourcePath: 'B/Note.md',
    });
    expect(fromB.content).toBe('read the [[A/Index#Setup|setup]] part');
    const fromA = processNoteContent({
      content: 'read the setup part',
      entries,
      settings,
      sourcePath: 'A/Note.md',
    });
    expect(fromA.content).toBe('read the [[A/Index#Setup|setup]] part');
  });

  it('targets the learned-surface owning copy among duplicate basenames (judge R1 D6)', () => {
    const entries: NoteIndexEntry[] = [
      { title: 'Café', path: 'A/Café.md', learnedAliases: ['brew'] },
      { title: 'Café', path: 'B/Café.md' },
    ];
    const result = processNoteContent({
      content: 'the brew is ready',
      entries,
      settings: createDefaultSettings(),
      sourcePath: 'B/Note.md',
    });
    // Surface taught by A/Café links to A/Café even from a B note -
    // same-folder resolution must not retarget it to B/Café.
    expect(result.content).toBe('the [[A/Café|brew]] is ready');
  });

  it('is idempotent for section links (own output stays protected)', () => {
    const entries: NoteIndexEntry[] = [
      { title: 'Project', path: 'Work/Project.md', headings: ['Setup'] },
    ];
    const settings = {
      ...createDefaultSettings(),
      includeSectionLinks: true,
    };
    const once = processNoteContent({
      content: 'read the setup part',
      entries,
      settings,
    });
    const twice = processNoteContent({
      content: once.content,
      entries,
      settings,
    });
    expect(once.changed).toBe(true);
    expect(twice.changed).toBe(false);
    expect(twice.content).toBe(once.content);
  });

  it('restricts created links to onlySurfaces (preview selections, UX-08)', () => {
    const entries: NoteIndexEntry[] = [
      {
        title: 'Café',
        path: 'Places/Café.md',
        learnedAliases: ['coffeehouse', 'brew spot'],
      },
    ];
    const result = processNoteContent({
      content: 'the coffeehouse and brew spot',
      entries,
      settings: createDefaultSettings(),
      onlySurfaces: new Set([surfaceKey('Café', 'coffeehouse', true)]),
    });
    expect(result.content).toBe('the [[Café|coffeehouse]] and brew spot');
  });

  it('links the frontmatter title property as a term', () => {
    const entries: NoteIndexEntry[] = [
      {
        title: 'Note 12',
        path: 'Note 12.md',
        frontmatterTitle: 'Onboarding Guide',
      },
    ];
    const result = processNoteContent({
      content: 'read the onboarding guide first',
      entries,
      settings: createDefaultSettings(),
    });
    expect(result.content).toBe('read the [[Note 12|onboarding guide]] first');
  });

  it('prefers an exact title over another note alias claiming it', () => {
    const entries: NoteIndexEntry[] = [
      { title: 'Project', path: 'A/Project.md' },
      { title: 'Other', path: 'B/Other.md', aliases: ['Project'] },
    ];
    const result = processNoteContent({
      content: 'the Project plan',
      entries,
      settings: createDefaultSettings(),
    });
    expect(result.content).toBe('the [[Project]] plan');
  });

  it('honors the per-note better-auto-linker: off opt-out', () => {
    const content = '---\nbetter-auto-linker: off\n---\nTalk about Project X.';
    const result = run(content);
    expect(result.changed).toBe(false);
    expect(result.optedOut).toBe(true);
    expect(result.content).toBe(content);
  });

  it('never links ignored titles', () => {
    const result = processNoteContent({
      content: 'Talk about Project X today.',
      entries: INDEX,
      settings: {
        ...createDefaultSettings(),
        ignoredTitles: ['project x'],
      },
    });
    expect(result.changed).toBe(false);
  });

  it('applies minimumTitleLength to short titles', () => {
    const entries: NoteIndexEntry[] = [{ title: 'AI', path: 'AI.md' }];
    const tooShort = processNoteContent({
      content: 'the AI topic',
      entries,
      settings: { ...createDefaultSettings(), minimumTitleLength: 3 },
    });
    expect(tooShort.changed).toBe(false);
    const longEnough = processNoteContent({
      content: 'the AI topic',
      entries,
      settings: createDefaultSettings(),
    });
    expect(longEnough.content).toBe('the [[AI]] topic');
  });

  it('links only the first occurrence when firstOccurrenceOnly is on', () => {
    const result = processNoteContent({
      content: 'Café here and Café there',
      entries: INDEX,
      settings: { ...createDefaultSettings(), firstOccurrenceOnly: true },
    });
    expect(result.linksCreated).toBe(1);
    expect(result.content).toBe('[[Café]] here and Café there');
  });

  it('restricts created links to onlyTitles (preview selections)', () => {
    const result = processNoteContent({
      content: 'Talk about Project X and Café things.',
      entries: INDEX,
      settings: createDefaultSettings(),
      onlyTitles: new Set(['Café']),
    });
    expect(result.content).toBe('Talk about Project X and [[Café]] things.');
    expect(result.details.map((d) => d.title)).toEqual(['Café']);
  });

  it('reports match details at absolute offsets including frontmatter', () => {
    const content = '---\ntags: [x]\n---\nTalk about Project X today.';
    const result = run(content);
    expect(result.details).toHaveLength(1);
    const detail = result.details[0];
    expect(detail?.title).toBe('Project X');
    expect(
      detail === undefined ? '' : content.slice(detail.start, detail.end)
    ).toBe('Project X');
  });

  it('resolves duplicate basenames to the source note folder', () => {
    const entries: NoteIndexEntry[] = [
      { title: 'Index', path: 'A/Index.md' },
      { title: 'Index', path: 'B/Index.md' },
    ];
    const result = processNoteContent({
      content: 'see the Index page',
      entries,
      settings: { ...createDefaultSettings(), linkType: 'markdown' },
      sourcePath: 'B/Note.md',
    });
    expect(result.content).toBe('see the [Index](B/Index.md) page');
  });

  it('escapes the alias pipe when the match sits in a table row', () => {
    const result = run('| project x | other |');
    expect(result.content).toBe('| [[Project X\\|project x]] | other |');
    const prose = run('project x and other prose');
    expect(prose.content).toBe('[[Project X|project x]] and other prose');
  });

  it('qualifies wikilink targets when the basename is duplicated', () => {
    const entries: NoteIndexEntry[] = [
      { title: 'Index', path: 'A/Index.md' },
      { title: 'Index', path: 'B/Index.md' },
    ];
    const result = processNoteContent({
      content: 'see the index page',
      entries,
      settings: createDefaultSettings(),
      sourcePath: 'B/Note.md',
    });
    expect(result.content).toBe('see the [[B/Index|index]] page');
    expect(result.details[0]?.qualifiedTarget).toBe('B/Index');
  });

  it('uses the host markdownTargetFor resolver for markdown links', () => {
    const result = processNoteContent({
      content: 'Talk about Project X today.',
      entries: INDEX,
      settings: { ...createDefaultSettings(), linkType: 'markdown' },
      sourcePath: 'Deep/Note.md',
      markdownTargetFor: (entryPath) =>
        entryPath === 'Work/Project X.md' ? 'Project X.md' : undefined,
    });
    expect(result.content).toBe(
      'Talk about [Project X](Project%20X.md) today.'
    );
    // Details carry the EFFECTIVE path (post-resolver), matching apply.
    expect(result.details[0]?.targetPath).toBe('Project X.md');
  });

  it('parses quoted and commented opt-out YAML values', () => {
    const quoted = run('---\nbetter-auto-linker: "off"\n---\nProject X here.');
    expect(quoted.optedOut).toBe(true);
    const commented = run(
      '---\nbetter-auto-linker: off # keep private\n---\nProject X here.'
    );
    expect(commented.optedOut).toBe(true);
    const single = run("---\nbetter-auto-linker: 'no'\n---\nProject X here.");
    expect(single.optedOut).toBe(true);
    const enabled = run('---\nbetter-auto-linker: on\n---\nProject X here.');
    expect(enabled.optedOut).toBe(false);
    expect(enabled.changed).toBe(true);
  });

  it('ignores opt-out lookalikes in block scalars and nested keys', () => {
    const blockScalar = run(
      '---\ndescription: |\n  better-auto-linker: off\nnotes: Café\n---\nTalk about Project X here and Café there.'
    );
    expect(blockScalar.optedOut).toBe(false);
    expect(blockScalar.changed).toBe(true);
    const nested = run(
      '---\nouter:\n  better-auto-linker: off\n---\nProject X here.'
    );
    expect(nested.optedOut).toBe(false);
    expect(nested.changed).toBe(true);
    const blockValue = run(
      '---\nbetter-auto-linker: |\n  off\n---\nProject X here.'
    );
    expect(blockValue.optedOut).toBe(true);
    // Consistently indented top-level keys still count (indent == the
    // block's minimum key indent); a deeper lookalike under a col-0
    // parent does not.
    const indented = run(
      '---\n title: x\n better-auto-linker: off\n---\nProject X here.'
    );
    expect(indented.optedOut).toBe(true);
    const mixedIndent = run(
      '---\ntitle: x\n better-auto-linker: off\n---\nProject X here.'
    );
    expect(mixedIndent.optedOut).toBe(false);
    // Consistently indented BLOCK-SCALAR form gets the same treatment.
    const indentedBlock = run(
      '---\n title: x\n better-auto-linker: |\n  off\n---\nProject X here.'
    );
    expect(indentedBlock.optedOut).toBe(true);
    const nestedBlock = run(
      '---\ntitle: x\nouter:\n  better-auto-linker: |\n    off\n---\nProject X here.'
    );
    expect(nestedBlock.optedOut).toBe(false);
    // A multi-line scalar merely BEGINNING with "off" is not "off".
    const multiLine = run(
      '---\nbetter-auto-linker: |\n  off\n  words\n---\nProject X here.'
    );
    expect(multiLine.optedOut).toBe(false);
    expect(multiLine.changed).toBe(true);
  });

  it('never links a crafted title that would break wikilink syntax (S-01)', () => {
    // End-to-end repro from the security audit: an alias on a crafted
    // basename must not splice a breakout payload into a victim note.
    const result = processNoteContent({
      content: 'the innocentword appears here',
      entries: [
        {
          title: 'Evil]] [[PrivateNote',
          path: 'Evil]] [[PrivateNote.md',
          aliases: ['innocentword'],
        },
      ],
      settings: createDefaultSettings(),
    });
    expect(result.changed).toBe(false);
    expect(result.content).toBe('the innocentword appears here');
  });

  it('still links a #-title in markdown mode with an encoded target (S-01)', () => {
    const result = processNoteContent({
      content: 'read the C# Guide today',
      entries: [{ title: 'C# Guide', path: 'C# Guide.md' }],
      settings: { ...createDefaultSettings(), linkType: 'markdown' as const },
    });
    expect(result.content).toBe('read the [C# Guide](C%23%20Guide.md) today');
  });

  it('falls back to the bare title when the qualified folder is unsafe (S-01)', () => {
    const result = processNoteContent({
      content: 'see the index page',
      entries: [
        { title: 'Index', path: 'Fold]]er/Index.md' },
        { title: 'Index', path: 'Other/Index.md' },
      ],
      settings: createDefaultSettings(),
      sourcePath: 'Elsewhere/Note.md',
    });
    expect(result.content).toBe('see the [[Index|index]] page');
  });

  it('honors the host-parsed opt-out the text parser cannot see (S-05)', () => {
    // Quoted YAML key: the hand parser misses it, Obsidian's frontmatter
    // does not — the union must still produce an untouched note.
    const result = processNoteContent({
      content: '---\n"better-auto-linker": off\n---\nProject X here.',
      entries: INDEX,
      settings: createDefaultSettings(),
      frontmatterOptOut: true,
    });
    expect(result.optedOut).toBe(true);
    expect(result.changed).toBe(false);
  });

  it('pins duplicate-basename fallbacks (T-09)', () => {
    const duplicates: NoteIndexEntry[] = [
      { title: 'Index', path: 'A/Index.md' },
      { title: 'Index', path: 'B/Index.md' },
    ];
    const markdown = {
      ...createDefaultSettings(),
      linkType: 'markdown' as const,
    };
    // Source in a third folder: first-in-group (path order) wins.
    const foreign = processNoteContent({
      content: 'see the Index page',
      entries: duplicates,
      settings: markdown,
      sourcePath: 'C/Note.md',
    });
    expect(foreign.content).toBe('see the [Index](A/Index.md) page');
    // Source in the vault root: the root copy is the same-folder match.
    const rooted = processNoteContent({
      content: 'see the Index page',
      entries: [
        { title: 'Index', path: 'Index.md' },
        { title: 'Index', path: 'A/Index.md' },
      ],
      settings: markdown,
      sourcePath: 'Note.md',
    });
    expect(rooted.content).toBe('see the [Index](Index.md) page');
  });

  it('falls back to the entry path when the markdown resolver returns undefined (T-10)', () => {
    const result = processNoteContent({
      content: 'Talk about Project X today.',
      entries: INDEX,
      settings: { ...createDefaultSettings(), linkType: 'markdown' },
      markdownTargetFor: () => undefined,
    });
    expect(result.content).toBe(
      'Talk about [Project X](Work/Project%20X.md) today.'
    );
    expect(result.details[0]?.targetPath).toBe('Work/Project X.md');
  });

  it('characterizes orphan prepared-index titles with no entry (T-12)', () => {
    // A caller-supplied prepared index can name a title no entry owns:
    // markdown falls back to the bare title, wikilinks emit [[Ghost]].
    const preparedIndex = prepareTitleIndex(
      [{ term: 'Ghost', title: 'Ghost' }],
      { ignoreAccents: true }
    );
    const markdown = processNoteContent({
      content: 'the Ghost here',
      entries: [],
      preparedIndex,
      settings: { ...createDefaultSettings(), linkType: 'markdown' },
    });
    expect(markdown.content).toBe('the [Ghost](Ghost) here');
    expect(markdown.details[0]?.targetPath).toBeUndefined();
    const wikilink = processNoteContent({
      content: 'the Ghost here',
      entries: [],
      preparedIndex,
      settings: createDefaultSettings(),
    });
    expect(wikilink.content).toBe('the [[Ghost]] here');
  });

  it('detects tables on non-final lines too (T-14)', () => {
    const result = processNoteContent({
      content: '| project x |\nplain second line',
      entries: INDEX,
      settings: createDefaultSettings(),
    });
    expect(result.content).toBe(
      '| [[Project X\\|project x]] |\nplain second line'
    );
    expect(result.details[0]?.inTable).toBe(true);
  });

  it('drops whitespace-only alias terms (T-16)', () => {
    const result = processNoteContent({
      content: 'the coffee is quiet',
      entries: [
        {
          title: 'Café',
          path: 'Places/Café.md',
          aliases: ['  ', ' Coffee '],
          frontmatterTitle: '  ',
        },
      ],
      settings: createDefaultSettings(),
    });
    expect(result.content).toBe('the [[Café|coffee]] is quiet');
  });

  it('pins opt-out parser decision edges (T-13, ST-2)', () => {
    // Unterminated quote: tolerated as "off" (gate decision: pin as-is).
    const unterminated = run('---\nbetter-auto-linker: "off\n---\nProject X.');
    expect(unterminated.optedOut).toBe(true);
    const bareFalse = run('---\nbetter-auto-linker: false\n---\nProject X.');
    expect(bareFalse.optedOut).toBe(true);
    expect(bareFalse.changed).toBe(false);
    const upper = run('---\nbetter-auto-linker: OFF\n---\nProject X.');
    expect(upper.optedOut).toBe(true);
    // Blank line inside another key's block scalar: the opt-out-looking
    // line is block CONTENT, not a key.
    const inBlock = run(
      '---\ndescription: |\n  text\n\n  better-auto-linker: off\n---\nProject X.'
    );
    expect(inBlock.optedOut).toBe(false);
    // Dedented opt-out key right after another key's block scalar: the
    // block decides null (not our key) and scanning continues to the key.
    const afterBlock = run(
      '---\ndescription: |\n  hello\nbetter-auto-linker: off\n---\nProject X.'
    );
    expect(afterBlock.optedOut).toBe(true);
    // Folded scalar value unfolds to "off".
    const folded = run('---\nbetter-auto-linker: >\n  off\n---\nProject X.');
    expect(folded.optedOut).toBe(true);
    // Block scalar whose full text is "off # comment" is not "off".
    const commentedBlock = run(
      '---\nbetter-auto-linker: |\n  off # comment\n---\nProject X.'
    );
    expect(commentedBlock.optedOut).toBe(false);
    // Duplicate keys: the pure parser returns on the FIRST key (the host
    // union in main.ts covers YAML last-wins; this pins the parser seam).
    const duplicate = run(
      '---\nbetter-auto-linker: on\nbetter-auto-linker: off\n---\nProject X.'
    );
    expect(duplicate.optedOut).toBe(false);
  });

  it('lists duplicate titles in first-appearance order (EX-2)', () => {
    expect(
      duplicateTitlesOf([
        { title: 'Index', path: 'A/Index.md' },
        { title: 'Solo', path: 'Solo.md' },
        { title: 'Index', path: 'B/Index.md' },
        { title: 'Pair', path: 'X/Pair.md' },
        { title: 'Index', path: 'C/Index.md' },
        { title: 'Pair', path: 'Y/Pair.md' },
      ])
    ).toEqual(['Index', 'Pair']);
    expect(duplicateTitlesOf([])).toEqual([]);
    expect(duplicateTitlesOf([{ title: 'Solo', path: 'Solo.md' }])).toEqual([]);
  });

  it('groups entries by title preserving order (PERF-2)', () => {
    const entries: NoteIndexEntry[] = [
      { title: 'Index', path: 'A/Index.md' },
      { title: 'Solo', path: 'Solo.md' },
      { title: 'Index', path: 'B/Index.md' },
    ];
    const groups = groupEntriesByTitle(entries);
    expect(groups.get('Index')?.map((e) => e.path)).toEqual([
      'A/Index.md',
      'B/Index.md',
    ]);
    expect(groups.get('Solo')).toHaveLength(1);
    // A prebuilt grouping passed in drives resolution identically.
    const result = processNoteContent({
      content: 'see the Index page',
      entries,
      entriesByTitle: groups,
      settings: { ...createDefaultSettings(), linkType: 'markdown' },
      sourcePath: 'B/Note.md',
    });
    expect(result.content).toBe('see the [Index](B/Index.md) page');
  });

  it('skips heading lines when skipHeadings is on', () => {
    const result = processNoteContent({
      content: '# Café overview\nbody Café text',
      entries: INDEX,
      settings: { ...createDefaultSettings(), skipHeadings: true },
    });
    expect(result.content).toBe('# Café overview\nbody [[Café]] text');
  });
});
