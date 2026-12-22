/**
 * PR J1 (Option 3) — age-aware Day-0 potential in makePlayer.
 *
 * Day-0 potential used to be ovr + rand(0, 30) at every age, so 27-29% of a
 * fresh league (33-35-year-olds included) started at POT 99. Headroom now
 * shrinks after the position's growth window. The draft class sets its own
 * potential from draft-slot bands; that output is pinned to 1510931e.
 */
import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { dayZeroPotentialHeadroomMax, generateDraftClass, makePlayer } from '../../src/core/player.js';
import { Utils } from '../../src/core/utils.js';
import { Constants } from '../../src/core/constants.js';

const POSITIONS = ['QB', 'RB', 'WR', 'TE', 'OL', 'DL', 'LB', 'CB', 'S', 'K', 'P'];
const peak = (pos) => Constants.PLAYER_CONFIG.PEAK_AGES[pos] ?? 27;
const windowOf = (pos, age) => (age <= peak(pos) - 2 ? 'growth' : age <= peak(pos) + 2 ? 'prime' : 'decline');

function league(seed) {
  Utils.setSeed(seed);
  const players = [];
  for (const pos of POSITIONS) {
    for (let age = 21; age <= 35; age += 1) {
      for (let i = 0; i < 12; i += 1) players.push(makePlayer(pos, age, 60 + ((i * 7 + age) % 36)));
    }
  }
  return players;
}

describe('PR J1 Day-0 potential', () => {
  const players = league(1684);

  it('potential >= ovr and <= 99 for every generated player', () => {
    for (const p of players) {
      expect(p.potential).toBeGreaterThanOrEqual(p.ovr);
      expect(p.potential).toBeLessThanOrEqual(99);
      expect(Number.isInteger(p.potential)).toBe(true);
    }
  });

  it('headroom never exceeds the age-aware maximum', () => {
    for (const p of players) {
      expect(p.potential - p.ovr, `${p.pos} ${p.age}`).toBeLessThanOrEqual(dayZeroPotentialHeadroomMax(p.pos, p.age));
    }
  });

  it('headroom shrinks after the growth window (growth > prime > decline)', () => {
    const by = { growth: [], prime: [], decline: [] };
    for (const p of players) by[windowOf(p.pos, p.age)].push(p.potential - p.ovr);
    const mean = (a) => a.reduce((s, v) => s + v, 0) / a.length;
    expect(by.growth.length).toBeGreaterThan(100);
    expect(by.prime.length).toBeGreaterThan(100);
    expect(by.decline.length).toBeGreaterThan(100);
    expect(mean(by.growth)).toBeGreaterThan(mean(by.prime));
    expect(mean(by.prime)).toBeGreaterThan(mean(by.decline));
    expect(Math.max(...by.prime)).toBeLessThanOrEqual(4);
    expect(Math.max(...by.decline)).toBeLessThanOrEqual(1);
  });

  it('youngest players keep the most room; the maximum follows the window boundaries', () => {
    expect(dayZeroPotentialHeadroomMax('WR', 21)).toBe(24); // growth ends at 25
    expect(dayZeroPotentialHeadroomMax('WR', 25)).toBe(8);
    expect(dayZeroPotentialHeadroomMax('WR', 26)).toBe(4);
    expect(dayZeroPotentialHeadroomMax('WR', 29)).toBe(4);
    expect(dayZeroPotentialHeadroomMax('WR', 30)).toBe(1);
    expect(dayZeroPotentialHeadroomMax('RB', 23)).toBe(8); // RB peak 25
    expect(dayZeroPotentialHeadroomMax('RB', 28)).toBe(1);
    expect(dayZeroPotentialHeadroomMax('OL', 27)).toBe(8); // OL peak 29
    expect(dayZeroPotentialHeadroomMax('OL', 31)).toBe(4);
  });

  it('POT 99 at Day 0 is a growth-window outcome, not a league-wide default', () => {
    const veterans = players.filter((p) => windowOf(p.pos, p.age) === 'decline');
    // Only a veteran already rated 98-99 can show POT 99.
    for (const p of veterans.filter((v) => v.potential >= 99)) expect(p.ovr).toBeGreaterThanOrEqual(98);
    const share99 = players.filter((p) => p.potential >= 99).length / players.length;
    expect(share99).toBeLessThan(0.2);
  });

  it('draft-class potential is byte-identical to 1510931e (bands and RNG stream untouched)', () => {
    Utils.setSeed(1684);
    const dc = generateDraftClass(2027, { classSize: 250 }).map((p) => [p.pos, p.age, p.ovr, p.potential, p.draftId]);
    expect(dc.slice(0, 3)).toEqual([['OL', 23, 86, 86, 11], ['WR', 21, 85, 85, 20], ['QB', 23, 84, 89, 5]]);
    expect(createHash('sha256').update(JSON.stringify(dc)).digest('hex'))
      .toBe('048ebc578478c981580226ab59e16e7abca494a7e337eb1d7fedc8b152473589');
  });

  it('draft-class potential stays inside its draft-slot band', () => {
    const band = (rank) => (rank <= 5 ? [85, 99] : rank <= 32 ? [78, 92] : rank <= 96 ? [70, 85] : rank <= 160 ? [62, 78] : [55, 72]);
    Utils.setSeed(20260613);
    for (const p of generateDraftClass(2027, { classSize: 250 })) {
      const slot = (p.pos === 'K' || p.pos === 'P') ? Math.max(p.draftId, 65) : p.draftId;
      const [lo, hi] = band(slot);
      expect(p.potential).toBeGreaterThanOrEqual(Math.min(99, Math.max(lo, p.ovr)));
      expect(p.potential).toBeLessThanOrEqual(Math.max(hi, p.ovr));
    }
  });
});
