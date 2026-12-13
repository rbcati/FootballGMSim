import { afterEach, describe, expect, it, vi } from 'vitest';
import { evaluateRetirements } from '../../src/core/retirement-system.js';
import { Utils } from '../../src/core/utils.js';
import { simulateCombineResults, simulateFortyTime } from '../../src/core/draft/draftScouting.js';
import { generateDraftClass } from '../../src/core/player.js';
import { _seededRand, getScoutReport } from '../../src/ui/draft/draftShared.js';

// Base-36 ids as Utils.id() produces them in real leagues.
const STRING_IDS = ['0uc1tmuek127', 'k3j9x0q2ab', 'zz9y8x7w6v', '1a2b3c4d5e'];

describe('PR F: retirement regression bonus is age-gated', () => {
  afterEach(() => vi.restoreAllMocks());

  // A roll of 0.05 retires a player only if something added chance (the
  // regression bonus is +10%); no traits, no injuries, OVR above 60.
  const retiresAt = (pos, age, progressionDelta) => {
    vi.spyOn(Utils, 'random').mockReturnValue(0.05);
    const player = { id: `${pos}-${age}`, pos, age, ovr: 72, ratings: { ovr: 72 }, progressionDelta };
    return evaluateRetirements([player]).retirements.length === 1;
  };

  it('never applies the bonus under 28', () => {
    expect(retiresAt('WR', 24, -9)).toBe(false);
    expect(retiresAt('QB', 27, -6)).toBe(false);
    expect(retiresAt('RB', 27, -9)).toBe(false);
  });

  it('applies it to RBs from 28 and everyone else from 30', () => {
    expect(retiresAt('RB', 28, -5)).toBe(true);
    expect(retiresAt('WR', 29, -9)).toBe(false);
    expect(retiresAt('WR', 30, -5)).toBe(true);
    expect(retiresAt('OL', 32, -7)).toBe(true);
  });

  it('needs a real 5-point OVR drop', () => {
    expect(retiresAt('WR', 31, -4)).toBe(false);
  });
});

describe('PR F: scout report for string player ids', () => {
  it('gives a finite seeded value for string ids and keeps numeric seeds unchanged', () => {
    const values = STRING_IDS.map((id) => _seededRand(id));
    for (const v of values) {
      expect(Number.isFinite(v)).toBe(true);
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThan(1);
    }
    expect(new Set(values).size).toBe(values.length);
    expect(_seededRand(STRING_IDS[0])).toBe(_seededRand(STRING_IDS[0]));

    const legacy = (seed) => { const x = Math.sin(seed * 9301 + 49297) * 233280; return x - Math.floor(x); };
    expect(_seededRand(42)).toBe(legacy(42));
    expect(_seededRand('42')).toBe(legacy(42));
  });

  it('prints a real range (never NaN) and a grade for a string-id prospect', () => {
    for (const id of STRING_IDS) {
      const report = getScoutReport(76, id);
      expect(report.range).toMatch(/^\d+–\d+$/);
      expect(report.range).not.toContain('NaN');
      const [low, high] = report.range.split('–').map(Number);
      expect(low).toBeLessThanOrEqual(high);
      expect(['A+', 'A', 'B+', 'B', 'C+', 'C']).toContain(report.grade);
    }
  });

  it('shows "—" when there is no overall to scout', () => {
    for (const missing of [undefined, null, NaN, 'abc']) {
      expect(getScoutReport(missing, STRING_IDS[0])).toEqual({ grade: '—', gradeColor: '#8E8E93', range: '—' });
    }
  });

  it('keeps grade thresholds for real overalls', () => {
    expect(getScoutReport(52, 7, 1)).toMatchObject({ grade: 'F', range: '52–52' });
    expect(getScoutReport(60, 7, 1).grade).toBe('D');
    expect(getScoutReport(75, 7, 1).grade).toBe('B');
    expect(getScoutReport(90, 7, 1).grade).toBe('A+');
    expect(getScoutReport('84', 7, 1).grade).toBe('A');
  });
});

describe('PR F: positional 40-yard dash', () => {
  it('separates position groups on a real generated draft class', () => {
    Utils.setSeed?.(2026);
    const prospects = generateDraftClass(2026, { classSize: 600 });
    const byGroup = { CB_WR: [], OL: [] };
    const byPos = {};
    for (const p of prospects) {
      const { fortyTime } = simulateCombineResults(p.pos, p.ratings);
      expect(Number.isFinite(fortyTime)).toBe(true);
      (byPos[p.pos] ??= []).push(fortyTime);
      if (p.pos === 'CB' || p.pos === 'WR') byGroup.CB_WR.push(fortyTime);
      if (p.pos === 'OL') byGroup.OL.push(fortyTime);
    }
    const avg = (xs) => xs.reduce((sum, x) => sum + x, 0) / xs.length;
    expect(byGroup.CB_WR.length).toBeGreaterThan(20);
    expect(byGroup.OL.length).toBeGreaterThan(20);
    expect(avg(byGroup.CB_WR)).toBeLessThan(4.6);
    expect(avg(byGroup.OL)).toBeGreaterThan(5.05);

    const posAverages = Object.values(byPos).filter((xs) => xs.length >= 5).map(avg);
    expect(Math.max(...posAverages) - Math.min(...posAverages)).toBeGreaterThanOrEqual(0.5);
  });

  it('is faster for better speed/acceleration and stays in a plausible window', () => {
    expect(simulateFortyTime('WR', 95, 93)).toBeLessThan(simulateFortyTime('WR', 70, 70));
    expect(simulateFortyTime('OL', 99, 99)).toBeGreaterThanOrEqual(4.22);
    expect(simulateFortyTime('CB', 20, 20)).toBeLessThanOrEqual(5.6);
    expect(simulateFortyTime('XYZ', 70, 70)).toBe(4.75);
  });
});
