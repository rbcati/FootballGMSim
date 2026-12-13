import { describe, expect, it } from 'vitest';
import {
  normalizePositionGroup,
  getPositionCaps,
  POSITION_FLOOR,
  POSITION_GROUPS,
  countByPositionGroup,
} from '../../src/core/roster/positionCaps.js';

const sum = (row) => Object.values(row).reduce((a, b) => a + b, 0);

describe('PR H: normalizePositionGroup', () => {
  it.each([
    ['OT', 'OL'], ['OG', 'OL'], ['C', 'OL'],
    ['DE', 'DL'], ['DT', 'DL'], ['EDGE', 'DL'],
    ['FS', 'S'], ['SS', 'S'], ['FB', 'RB'],
    ['K', 'K'], ['P', 'P'],
  ])('%s -> %s', (code, group) => {
    expect(normalizePositionGroup(code)).toBe(group);
  });

  it('passes canonical group codes through and keeps K and P separate', () => {
    for (const g of ['QB', 'RB', 'WR', 'TE', 'OL', 'DL', 'LB', 'CB', 'S', 'K', 'P']) {
      expect(normalizePositionGroup(g)).toBe(g);
    }
    expect(normalizePositionGroup('K')).not.toBe(normalizePositionGroup('P'));
  });

  it('counts sub-positions toward their group', () => {
    const counts = countByPositionGroup([{ pos: 'OT' }, { pos: 'OG' }, { pos: 'C' }, { pos: 'DE' }, { pos: 'FS' }, { pos: 'FB' }]);
    expect(counts).toMatchObject({ OL: 3, DL: 1, S: 1, RB: 1 });
  });
});

describe('PR H: two-row position cap table', () => {
  it('offseason (90-man) row: K 2 / P 2, sums above 90', () => {
    const row = getPositionCaps('offseason');
    expect(row).toMatchObject({ QB: 5, RB: 8, WR: 12, TE: 6, OL: 16, DL: 16, LB: 12, CB: 12, S: 8, K: 2, P: 2 });
    expect(sum(row)).toBe(99);
    expect(sum(row)).toBeGreaterThan(90);
  });

  it('regular (53-man) row: K 1 / P 1, sums above 53', () => {
    const row = getPositionCaps('regular');
    expect(row).toMatchObject({ QB: 3, RB: 5, WR: 7, TE: 4, OL: 10, DL: 10, LB: 8, CB: 7, S: 5, K: 1, P: 1 });
    expect(sum(row)).toBe(61);
    expect(sum(row)).toBeGreaterThan(53);
  });

  it('1 K / 1 P lives only on the 53-man row', () => {
    expect(getPositionCaps('offseason').K).toBeGreaterThan(1);
    expect(getPositionCaps('offseason').P).toBeGreaterThan(1);
    expect(getPositionCaps('regular').K).toBe(1);
    expect(getPositionCaps('regular').P).toBe(1);
  });

  it('floors never exceed either cap row and cover every group', () => {
    for (const target of ['offseason', 'regular']) {
      const caps = getPositionCaps(target);
      for (const g of POSITION_GROUPS) {
        expect(POSITION_FLOOR[g], `${target} ${g}`).toBeLessThanOrEqual(caps[g]);
      }
    }
    expect(sum(POSITION_FLOOR)).toBeLessThan(53);
  });

  it('rejects an unknown roster target', () => {
    expect(() => getPositionCaps('summer')).toThrow();
  });
});
