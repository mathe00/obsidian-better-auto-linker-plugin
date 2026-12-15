/** Unit tests for parsed opt-out values (split from auto-linker.test in U-11). */

import { describe, expect, it } from 'vitest';
import { isAutoLinkOptOutValue } from './opt-out';

describe('isAutoLinkOptOutValue', () => {
  it('classifies parsed opt-out values', () => {
    expect(isAutoLinkOptOutValue(false)).toBe(true);
    expect(isAutoLinkOptOutValue('off')).toBe(true);
    expect(isAutoLinkOptOutValue(' OFF ')).toBe(true);
    expect(isAutoLinkOptOutValue('no')).toBe(true);
    expect(isAutoLinkOptOutValue(true)).toBe(false);
    expect(isAutoLinkOptOutValue('on')).toBe(false);
    expect(isAutoLinkOptOutValue(undefined)).toBe(false);
    expect(isAutoLinkOptOutValue(0)).toBe(false);
  });
});
