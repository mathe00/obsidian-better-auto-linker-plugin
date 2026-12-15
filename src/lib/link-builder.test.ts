/** Unit tests for link rendering. */

import { describe, expect, it } from 'vitest';
import {
  buildLink,
  encodeLinkTarget,
  hasUnsafeWikilinkTarget,
} from './link-builder';
import { createDefaultSettings } from '../types';
import type { TitleMatch } from './matcher';

function makeMatch(title: string, matchedText: string): TitleMatch {
  return { start: 0, end: matchedText.length, title, matchedText };
}

describe('encodeLinkTarget', () => {
  it('encodes spaces and non-ASCII while keeping slashes', () => {
    expect(encodeLinkTarget('My Notes/Café corner.md')).toBe(
      'My%20Notes/Caf%C3%A9%20corner.md'
    );
  });

  it('also encodes parentheses which would break markdown targets', () => {
    expect(encodeLinkTarget('Ideas/Spark (v2).md')).toBe(
      'Ideas/Spark%20%28v2%29.md'
    );
  });
});

describe('buildLink', () => {
  it('renders a piped wikilink preserving case by default', () => {
    const link = buildLink(
      makeMatch('Machine Learning', 'machine learning'),
      'AI/Machine Learning.md',
      createDefaultSettings()
    );
    expect(link).toBe('[[Machine Learning|machine learning]]');
  });

  it('collapses the alias when it equals the title', () => {
    const link = buildLink(
      makeMatch('Project X', 'Project X'),
      'Project X.md',
      createDefaultSettings()
    );
    expect(link).toBe('[[Project X]]');
  });

  it('uses canonical casing when preserveCase is off, collapsing useless pipes', () => {
    const settings = { ...createDefaultSettings(), preserveCase: false };
    const link = buildLink(makeMatch('Café', 'CAFE'), 'Café.md', settings);
    expect(link).toBe('[[Café]]');
  });

  it('always renders bare simple wikilinks', () => {
    const settings = {
      ...createDefaultSettings(),
      linkType: 'simple-wikilink' as const,
    };
    const link = buildLink(makeMatch('Café', 'cafe'), 'Café.md', settings);
    expect(link).toBe('[[Café]]');
  });

  it('renders percent-encoded markdown links', () => {
    const settings = {
      ...createDefaultSettings(),
      linkType: 'markdown' as const,
    };
    const link = buildLink(
      makeMatch('Café', 'cafe'),
      'My Notes/Café.md',
      settings
    );
    expect(link).toBe('[cafe](My%20Notes/Caf%C3%A9.md)');
  });

  it('markdown labels respect preserveCase=off', () => {
    const settings = {
      ...createDefaultSettings(),
      linkType: 'markdown' as const,
      preserveCase: false,
    };
    const link = buildLink(
      makeMatch('Zettelkasten', 'zettelkasten'),
      'Methods/Zettelkasten.md',
      settings
    );
    expect(link).toBe('[Zettelkasten](Methods/Zettelkasten.md)');
  });

  it('escapes the alias pipe for table rows', () => {
    const link = buildLink(
      makeMatch('Meeting', 'meeting'),
      'Meeting.md',
      createDefaultSettings(),
      { escapePipeForTable: true }
    );
    expect(link).toBe('[[Meeting\\|meeting]]');
  });

  it('uses the qualified target for wikilinks when provided', () => {
    const aliased = buildLink(
      makeMatch('Index', 'index'),
      'B/Index.md',
      createDefaultSettings(),
      { qualifiedTarget: 'B/Index' }
    );
    expect(aliased).toBe('[[B/Index|index]]');
    const simple = buildLink(
      makeMatch('Index', 'Index'),
      'B/Index.md',
      { ...createDefaultSettings(), linkType: 'simple-wikilink' as const },
      { qualifiedTarget: 'B/Index' }
    );
    // Qualified target, but the title stays the VISIBLE text.
    expect(simple).toBe('[[B/Index|Index]]');
    const collapsed = buildLink(
      makeMatch('Index', 'Index'),
      'B/Index.md',
      createDefaultSettings(),
      { qualifiedTarget: 'B/Index' }
    );
    // Collapsed alias must not drop the alias when qualified: bare
    // [[B/Index]] would DISPLAY the folder path instead of the title.
    expect(collapsed).toBe('[[B/Index|Index]]');
  });

  it('collapses the wikilink branch when the qualified target is the title', () => {
    const link = buildLink(
      makeMatch('Index', 'Index'),
      'Index.md',
      createDefaultSettings(),
      { qualifiedTarget: 'Index' }
    );
    expect(link).toBe('[[Index]]');
  });

  it('uses a table-escaped separator in the simple qualified branch', () => {
    const link = buildLink(
      makeMatch('Index', 'Index'),
      'B/Index.md',
      { ...createDefaultSettings(), linkType: 'simple-wikilink' as const },
      { qualifiedTarget: 'B/Index', escapePipeForTable: true }
    );
    expect(link).toBe('[[B/Index\\|Index]]');
  });

  it('collapses the simple branch when the qualified target is the title', () => {
    const link = buildLink(
      makeMatch('Index', 'Index'),
      'Index.md',
      { ...createDefaultSettings(), linkType: 'simple-wikilink' as const },
      { qualifiedTarget: 'Index' }
    );
    expect(link).toBe('[[Index]]');
  });

  it('escapes embedded pipes in alias and label inside tables', () => {
    const wikilink = buildLink(
      makeMatch('Target', 'a|b'),
      'Target.md',
      createDefaultSettings(),
      { escapePipeForTable: true }
    );
    expect(wikilink).toBe('[[Target\\|a\\|b]]');
    const markdown = buildLink(
      makeMatch('Target', 'a|b'),
      'Target.md',
      { ...createDefaultSettings(), linkType: 'markdown' as const },
      { escapePipeForTable: true }
    );
    expect(markdown).toBe('[a\\|b](Target.md)');
  });

  it('escapes markdown labels so a crafted title cannot break out (S-01)', () => {
    const settings = {
      ...createDefaultSettings(),
      linkType: 'markdown' as const,
      preserveCase: false,
    };
    // preserveCase off makes the canonical title the label: `]` must be
    // escaped or the label closes early and injects a fake link.
    const fromTitle = buildLink(
      makeMatch('Evil](x', 'word'),
      'Evil](x.md',
      settings
    );
    expect(fromTitle).toBe('[Evil\\](x](Evil%5D%28x.md)');
    const fromMatched = buildLink(makeMatch('Target', 'a]b'), 'Target.md', {
      ...createDefaultSettings(),
      linkType: 'markdown' as const,
    });
    expect(fromMatched).toBe('[a\\]b](Target.md)');
  });

  it('flags wikilink-unsafe targets', () => {
    expect(hasUnsafeWikilinkTarget('Fold]]er/Index')).toBe(true);
    expect(hasUnsafeWikilinkTarget('A|B')).toBe(true);
    expect(hasUnsafeWikilinkTarget('Note#Head')).toBe(true);
    expect(hasUnsafeWikilinkTarget('Plain/Title')).toBe(false);
  });

  it('renders section wikilinks always piped (bare renders "Note > Heading")', () => {
    const link = buildLink(
      { ...makeMatch('Project', 'setup'), section: 'Setup' },
      'Work/Project.md',
      createDefaultSettings()
    );
    expect(link).toBe('[[Project#Setup|setup]]');
    // Even when the typed text IS the heading, it must stay piped.
    const exact = buildLink(
      { ...makeMatch('Project', 'Setup'), section: 'Setup' },
      'Work/Project.md',
      createDefaultSettings()
    );
    expect(exact).toBe('[[Project#Setup|Setup]]');
  });

  it('renders section wikilinks with the canonical heading when preserveCase is off', () => {
    const link = buildLink(
      { ...makeMatch('Project', 'setup'), section: 'Setup' },
      'Work/Project.md',
      { ...createDefaultSettings(), preserveCase: false }
    );
    expect(link).toBe('[[Project#Setup|Setup]]');
  });

  it('renders qualified duplicate section targets', () => {
    const link = buildLink(
      { ...makeMatch('Index', 'setup'), section: 'Setup' },
      'B/Index.md',
      createDefaultSettings(),
      { qualifiedTarget: 'B/Index' }
    );
    expect(link).toBe('[[B/Index#Setup|setup]]');
  });

  it('renders simple wikilink sections piped with display text, never bare', () => {
    const settings = {
      ...createDefaultSettings(),
      linkType: 'simple-wikilink' as const,
    };
    const kept = buildLink(
      { ...makeMatch('Project', 'setup'), section: 'Setup' },
      'Work/Project.md',
      settings
    );
    expect(kept).toBe('[[Project#Setup|setup]]');
    const canonical = buildLink(
      { ...makeMatch('Project', 'setup'), section: 'Setup' },
      'Work/Project.md',
      { ...settings, preserveCase: false }
    );
    expect(canonical).toBe('[[Project#Setup|Setup]]');
  });

  it('renders markdown section links with an encoded fragment', () => {
    const settings = {
      ...createDefaultSettings(),
      linkType: 'markdown' as const,
    };
    const link = buildLink(
      { ...makeMatch('Café', 'menu du jour'), section: 'Menu du jour' },
      'Places/Café.md',
      settings
    );
    expect(link).toBe('[menu du jour](Places/Caf%C3%A9.md#Menu%20du%20jour)');
    const canonical = buildLink(
      { ...makeMatch('Café', 'menu'), section: 'Menu du jour' },
      'Places/Café.md',
      { ...settings, preserveCase: false }
    );
    expect(canonical).toBe(
      '[Menu du jour](Places/Caf%C3%A9.md#Menu%20du%20jour)'
    );
  });

  it('escapes the table separator in section wikilinks', () => {
    const link = buildLink(
      { ...makeMatch('Project', 'setup'), section: 'Setup' },
      'Work/Project.md',
      createDefaultSettings(),
      { escapePipeForTable: true }
    );
    expect(link).toBe('[[Project#Setup\\|setup]]');
  });

  it('falls back to bare-title markdown target without a path', () => {
    const settings = {
      ...createDefaultSettings(),
      linkType: 'markdown' as const,
    };
    const link = buildLink(makeMatch('Orphan', 'Orphan'), undefined, settings);
    expect(link).toBe('[Orphan](Orphan)');
  });
});
