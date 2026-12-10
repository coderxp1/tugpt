import { describe, expect, it } from 'vitest';
import { autoGrowHeight } from './autoGrow';

// The composer's real metrics: font-size 15.5px at line-height 1.5, 6px+6px padding.
const M = { lineHeight: 23.25, maxRows: 8, paddingY: 12 };

describe('autoGrowHeight', () => {
  it('a single line sits at the one-row floor', () => {
    expect(autoGrowHeight(35.25, M)).toBe(35.25);
    expect(autoGrowHeight(0, M)).toBe(35.25); // jsdom-style 0 still yields the floor
  });

  it('grows line by line while under the cap', () => {
    expect(autoGrowHeight(58.5, M)).toBe(58.5); // two lines
    expect(autoGrowHeight(105, M)).toBe(105); // four lines
  });

  it('stops at maxRows and lets the textarea scroll beyond that', () => {
    expect(autoGrowHeight(500, M)).toBe(23.25 * 8 + 12);
    expect(autoGrowHeight(23.25 * 8 + 12, M)).toBe(23.25 * 8 + 12);
  });

  it('honours a taller minimum for the hero composer', () => {
    expect(autoGrowHeight(40, { ...M, minRows: 3 })).toBe(23.25 * 3 + 12);
  });

  it('degrades safely on unusable measurements', () => {
    expect(autoGrowHeight(120, { lineHeight: Number.NaN, maxRows: 8 })).toBe(120);
    expect(autoGrowHeight(Number.NaN, M)).toBe(35.25);
  });
});
