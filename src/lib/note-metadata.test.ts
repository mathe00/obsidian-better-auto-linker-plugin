/** Unit tests for pure frontmatter metadata extraction (EX-1). */

import { describe, expect, it } from 'vitest';
import { parseNoteFrontmatter } from './note-metadata';

describe('parseNoteFrontmatter', () => {
  it('reads an aliases array and a string title', () => {
    expect(
      parseNoteFrontmatter({
        aliases: ['Coffee', 'Café Central'],
        title: 'My Café',
      })
    ).toEqual({
      aliases: ['Coffee', 'Café Central'],
      frontmatterTitle: 'My Café',
    });
  });

  it('wraps a single-string aliases value', () => {
    expect(parseNoteFrontmatter({ aliases: 'Coffee' })).toEqual({
      aliases: ['Coffee'],
      frontmatterTitle: undefined,
    });
  });

  it('filters non-string alias members', () => {
    expect(
      parseNoteFrontmatter({ aliases: ['Keep', 42, null, 'Also Keep'] }).aliases
    ).toEqual(['Keep', 'Also Keep']);
  });

  it('yields nothing for missing or malformed shapes', () => {
    expect(parseNoteFrontmatter(undefined)).toEqual({
      aliases: [],
      frontmatterTitle: undefined,
    });
    expect(parseNoteFrontmatter({})).toEqual({
      aliases: [],
      frontmatterTitle: undefined,
    });
    expect(parseNoteFrontmatter({ aliases: 42, title: 42 })).toEqual({
      aliases: [],
      frontmatterTitle: undefined,
    });
    expect(parseNoteFrontmatter({ aliases: null, title: null })).toEqual({
      aliases: [],
      frontmatterTitle: undefined,
    });
  });
});
