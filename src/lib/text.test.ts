/**
 * Unit tests for low-level text helpers - including regression coverage for
 * the index-shift bug that affected the Python predecessor.
 */

import { describe, expect, it } from 'vitest';
import { escapeRegExp, splitFrontmatter, stripAccentsWithMap } from './text';

describe('escapeRegExp', () => {
  it('escapes every regex metacharacter', () => {
    expect(escapeRegExp('a.b*c?(d)e[f]g$h|i^j{k}l\\m')).toBe(
      'a\\.b\\*c\\?\\(d\\)e\\[f\\]g\\$h\\|i\\^j\\{k\\}l\\\\m'
    );
  });

  it('leaves plain words untouched', () => {
    expect(escapeRegExp('Project X')).toBe('Project X');
  });
});

describe('splitFrontmatter', () => {
  it('splits a standard frontmatter block', () => {
    const content = '---\ntitle: Hello\n---\n\nBody here.';
    const { frontmatter, body } = splitFrontmatter(content);
    expect(frontmatter).toBe('---\ntitle: Hello\n---\n');
    expect(body).toBe('\nBody here.');
  });

  it('preserves CRLF line endings', () => {
    const content = '---\r\ntag: x\r\n---\r\nBody.';
    const { frontmatter, body } = splitFrontmatter(content);
    expect(frontmatter).toBe('---\r\ntag: x\r\n---\r\n');
    expect(body).toBe('Body.');
  });

  it('returns everything as body when there is no frontmatter', () => {
    expect(splitFrontmatter('Just text.\n---\nlater')).toEqual({
      frontmatter: '',
      body: 'Just text.\n---\nlater',
    });
  });

  it('treats a lone opening fence at EOF as plain content', () => {
    // The fence regex's `$` alternative: content is exactly the fence.
    expect(splitFrontmatter('---')).toEqual({
      frontmatter: '',
      body: '---',
    });
    expect(splitFrontmatter('---  ')).toEqual({
      frontmatter: '',
      body: '---  ',
    });
  });

  it('treats an unterminated fence as plain content', () => {
    const content = '---\nkey: value\nno closing fence';
    expect(splitFrontmatter(content)).toEqual({
      frontmatter: '',
      body: content,
    });
  });

  it('does not confuse a --- line later in the document', () => {
    const content = 'Intro\n---\nrule\n---\nEnd';
    expect(splitFrontmatter(content)).toEqual({
      frontmatter: '',
      body: content,
    });
  });

  it('handles frontmatter with trailing spaces on fences', () => {
    const content = '--- \nkey: v\n---  \nbody';
    const { frontmatter, body } = splitFrontmatter(content);
    expect(frontmatter).toContain('key: v');
    expect(body).toBe('body');
  });
});

describe('stripAccentsWithMap', () => {
  it('strips accents from composed characters', () => {
    expect(stripAccentsWithMap('café').text).toBe('cafe');
    expect(stripAccentsWithMap('Étoile').text).toBe('Etoile');
  });

  it('is idempotent for ASCII input', () => {
    expect(stripAccentsWithMap('plain text 42').text).toBe('plain text 42');
  });

  it('maps normalized indices back to original offsets', () => {
    // NFD decomposition of 'é' yields TWO units ('e' + combining accent),
    // so naive index reuse shifts offsets - the exact Python V2 bug.
    const source = 'un café très chaud';
    const { text, map } = stripAccentsWithMap(source);
    expect(text).toBe('un cafe tres chaud');

    // Rebuild the original text using only the map.
    let rebuilt = '';
    let cursor = 0;
    for (const originalIndex of map) {
      if (originalIndex > cursor) {
        rebuilt += source.slice(cursor, originalIndex);
      }
      rebuilt += source.charAt(originalIndex);
      cursor = originalIndex + 1;
    }
    rebuilt += source.slice(cursor);
    expect(rebuilt).toBe(source);
  });

  it('never tears surrogate pairs apart (emoji before accented word)', () => {
    // 😀 is two UTF-16 code units; the accented word follows it.
    const source = '😀 café';
    const { text, map } = stripAccentsWithMap(source);
    expect(text).toBe('😀 cafe');
    // The map must be aligned with UTF-16 string indices, not array
    // positions - otherwise every offset after an astral char shifts.
    expect(map).toHaveLength(text.length);
    const cIndex = text.indexOf('c');
    expect(map[cIndex]).toBe(source.indexOf('c'));
  });

  it('folds ligatures like œ to their ASCII spelling', () => {
    // So "oeuvre" typed in text can match a note titled "Œuvre".
    expect(stripAccentsWithMap('œuvre').text).toBe('oeuvre');
    expect(stripAccentsWithMap('Œuvre').text).toBe('OEuvre');
  });

  it('folds ß to ss while keeping every index mapped to the ß', () => {
    const { text, map } = stripAccentsWithMap('Straße');
    expect(text).toBe('Strasse');
    expect(map).toHaveLength(text.length);
    // Both folded 's' slots point back at the single original 'ß' (index 4).
    expect(map[4]).toBe(4);
    expect(map[5]).toBe(4);
  });

  it('folds curly apostrophes and non-breaking spaces to plain ones', () => {
    expect(stripAccentsWithMap('l’amour').text).toBe("l'amour");
    expect(stripAccentsWithMap('Machine\u00A0Learning').text).toBe(
      'Machine Learning'
    );
    expect(stripAccentsWithMap('a\u2014b').text).toBe('a-b');
  });

  it('drops zero-width spaces without breaking the index invariant', () => {
    const { text, map } = stripAccentsWithMap('ca\u200Bfé');
    expect(text).toBe('cafe');
    expect(map).toHaveLength(text.length);
  });

  it('keeps map.length === text.length over mixed samples', () => {
    const samples = [
      'Œuvre et Straße — l’amour',
      '😀 café\u00A0thé',
      'plain ASCII 123',
      'Æsop\tfables',
    ];
    for (const sample of samples) {
      const { text, map } = stripAccentsWithMap(sample);
      expect(map).toHaveLength(text.length);
    }
  });

  it('holds the index invariant over a seeded token corpus (PBT-1)', () => {
    // Deterministic PRNG (mulberry32, fixed seed): failures reproduce
    // byte-for-byte, no property framework or new dependency needed.
    let seed = 0xc0ffee;
    const next = (): number => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    // Every SPECIAL_FOLDS/PUNCTUATION_FOLDS key, combining sequences,
    // astral chars, lone surrogates, CJK.
    const TOKENS = [
      'a',
      'Z',
      '0',
      ' ',
      'é',
      'e\u0301',
      'ß',
      'ẞ',
      'æ',
      'Æ',
      'œ',
      'Œ',
      'ø',
      'Ø',
      'đ',
      'Đ',
      'ł',
      'Ł',
      'þ',
      'Þ',
      'ð',
      'Ð',
      '\u00A0',
      '\u202F',
      '\u2007',
      '\u2018',
      '\u2019',
      '\u201C',
      '\u201E',
      '\u00AB',
      '\u00BB',
      '\u2014',
      '\u2212',
      '\u200B',
      '😀',
      '\u{10000}',
      '日本',
      '\uD800',
      '\uDC00',
      'ñ',
      'ü',
      '\u0301',
    ];
    for (let i = 0; i < 3000; i += 1) {
      const length = Math.floor(next() * 24);
      let source = '';
      for (let k = 0; k < length; k += 1) {
        source += TOKENS[Math.floor(next() * TOKENS.length)] ?? '';
      }
      const { text, map } = stripAccentsWithMap(source);
      expect(map).toHaveLength(text.length);
      // Every map slot is a code-point start in the source, non-decreasing.
      const starts = new Set<number>();
      let offset = 0;
      for (const ch of source) {
        starts.add(offset);
        offset += ch.length;
      }
      let previous = -1;
      for (const mapped of map) {
        expect(mapped).toBeGreaterThanOrEqual(previous);
        expect(starts.has(mapped)).toBe(true);
        previous = mapped;
      }
      // Stripping is idempotent on its own output.
      expect(stripAccentsWithMap(text).text).toBe(text);
    }
  });

  it('round-trips escapeRegExp over a seeded metachar corpus (PBT-2)', () => {
    let seed = 0xbadc0de;
    const next = (): number => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const TOKENS = [
      '.',
      '*',
      '+',
      '?',
      '^',
      '$',
      '{',
      '}',
      '(',
      ')',
      '|',
      '[',
      ']',
      '\\',
      'a',
      'é',
    ];
    for (let i = 0; i < 500; i += 1) {
      const length = Math.floor(next() * 12);
      let source = '';
      for (let k = 0; k < length; k += 1) {
        source += TOKENS[Math.floor(next() * TOKENS.length)] ?? '';
      }
      const pattern = new RegExp(`^${escapeRegExp(source)}$`, 'u');
      expect(pattern.test(source)).toBe(true);
      expect(pattern.test(`${source}x`)).toBe(false);
    }
  });
});
