/**
 * PR J1 (Option 2) — attributesV2 growth stops at potential.
 *
 * Positive weekly and offseason gains are capped so the displayed
 * (calibrated) overall never rises above potential, and stop entirely once it
 * is there. Missing potential leaves behaviour unchanged. Decline-side output
 * (negative deltas, the attributes they move, and attribute XP) is pinned to
 * the 1510931e engine by sha256 of a deterministic fixture.
 */
import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import {
  capPositiveAttributeGainsAtPotential,
  capPositiveGainsAtPotential,
  processOffseasonEvolution,
  processWeeklyEvolution,
} from '../../src/core/progression/evolutionEngine.ts';
import { calculateOverallFromAttributesV2, calculateRawOverallFromAttributesV2 } from '../../src/worker/playerDerivedRatings.js';

const sha = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const shown = calculateOverallFromAttributesV2;

// Golden values produced by the engine at 1510931e on the fixture below.
const BASE = {
  weekly: 'db29cfc66626c61dcf2cfd5698fee8419dfb5f5b2b1ad50173848c9ced63440c',
  offseason: '009b3ebe59d1e8473ddf1ea3c7d01770cdd98813f956234ebf7ff1189c12e897',
  weeklyDecline: '4469300cd02356e5e876edf70883b855f849c5eb2391e342f0f57f0b8801a336',
  offseasonDecline: 'c8aa23d749563b12aa8fc91509c88d3c0689a4a734de5087a9d753f3480438f2',
};

// ── Deterministic fixture ────────────────────────────────────────────────────
const KEYS = ['release', 'routeRunning', 'separation', 'catchInTraffic', 'ballTracking', 'throwAccuracyShort', 'throwAccuracyDeep', 'throwPower', 'decisionMaking', 'pocketPresence', 'passBlockFootwork', 'passBlockStrength', 'passRush', 'pressCoverage', 'zoneCoverage'];
const ROSTER = [['QB', 22], ['QB', 35], ['WR', 23], ['WR', 34], ['OL', 24], ['OL', 36], ['DL', 25], ['DL', 33], ['CB', 30], ['RB', 31], ['LB', 27], ['S', 38], ['TE', 29], ['CB', 22]];
const STATS = {
  QB: { passAtt: 38, passComp: 27, passYd: 320, passTD: 3, interceptions: 0, sacks: 1 },
  WR: { targets: 11, receptions: 8, recYd: 120, recTD: 1 },
  TE: { targets: 6, receptions: 5, recYd: 60, recTD: 1 },
  RB: { rushAtt: 20, rushYd: 95, rushTD: 1, receptions: 3, recYd: 25, targets: 4 },
  DL: { sacks: 2, pressures: 5, tackles: 6 },
  LB: { sacks: 1, pressures: 3, tackles: 9 },
  CB: { passesDefended: 3, interceptions: 1, tackles: 5 },
  S: { passesDefended: 2, interceptions: 1, tackles: 7 },
  OL: {},
};
function buildPlayers({ potential } = {}) {
  return ROSTER.map(([pos, age], i) => {
    const attributesV2 = {};
    const attributeXp = {};
    KEYS.forEach((key, j) => {
      attributesV2[key] = 45 + ((i * 37 + j * 11) % 50);
      attributeXp[key] = age >= 33 ? -30 + ((i + j) % 7) : ((i * 5 + j * 3) % 40) - 5;
    });
    const player = {
      id: `j1p${i}`, name: `J1 Player ${i}`, pos, age, teamId: i % 2 ? 1 : 2,
      attributesV2, attributeXp,
      growthHistory: [{ seasonId: 2027, week: 3, deltas: { routeRunning: 2, throwAccuracyShort: 3, passRush: 1 }, totalDelta: 6, notes: [] }],
    };
    if (potential !== undefined) player.potential = potential;
    return player;
  });
}
const DRIVE = { plays: 68, rushYd: 120, rushAtt: 28, sacksAllowed: 2, explosivePlays: 5, sacksMade: 3 };
function buildResults(players) {
  const home = {}; const away = {};
  for (const p of players) {
    const old = p.age >= 33;
    (p.teamId === 1 ? home : away)[p.id] = { pos: p.pos, stats: old ? {} : { ...(STATS[p.pos] ?? {}) } };
  }
  return [{ home: 1, away: 2, boxScore: { home, away }, teamDriveStats: { home: DRIVE, away: DRIVE } }];
}
const FOCUS = { 1: { staffQuality: 70, medicalQuality: 60, facilityQuality: 65 }, 2: { staffQuality: 55, medicalQuality: 40, facilityQuality: 50 } };
function weeklyInput(players, extra = {}) {
  return { players, results: buildResults(players), week: 5, seasonId: 2027, seed: 99, teamFocusByTeamId: FOCUS, ...extra };
}
function offseasonInput(players, extra = {}) {
  return { players, seasonId: 2027, seed: 7, teamFocusByTeamId: FOCUS, ...extra };
}
function declineProjection(result, { includeXp }) {
  return result.updates
    .map((u) => {
      const neg = {};
      const negAttrs = {};
      for (const key of KEYS) {
        const d = Number(u.growthHistoryEntry.deltas[key] ?? 0);
        if (d < 0) { neg[key] = d; negAttrs[key] = u.attributesV2[key]; }
      }
      return includeXp ? { id: u.playerId, neg, negAttrs, xp: u.attributeXp } : { id: u.playerId, neg, negAttrs };
    })
    .filter((row) => includeXp || Object.keys(row.neg).length > 0)
    .sort((a, b) => a.id.localeCompare(b.id));
}

// ─────────────────────────────────────────────────────────────────────────────

const positiveDeltaCount = (result) => result.updates
  .reduce((sum, u) => sum + Object.values(u.growthHistoryEntry.deltas).filter((d) => Number(d) > 0).length, 0);

describe('PR J1 potential ceiling: unchanged when potential is missing', () => {
  it('weekly and offseason output is byte-identical to 1510931e without potential', () => {
    expect(sha(processWeeklyEvolution(weeklyInput(buildPlayers())))).toBe(BASE.weekly);
    expect(sha(processOffseasonEvolution(offseasonInput(buildPlayers())))).toBe(BASE.offseason);
    // ...also when the worker supplies the overall function but potential is absent.
    expect(sha(processWeeklyEvolution(weeklyInput(buildPlayers(), { overallForAttributes: shown })))).toBe(BASE.weekly);
    expect(sha(processOffseasonEvolution(offseasonInput(buildPlayers(), { overallForAttributes: shown })))).toBe(BASE.offseason);
    expect(sha(processOffseasonEvolution(offseasonInput(buildPlayers({ potential: null }), { overallForAttributes: shown })))).toBe(BASE.offseason);
  });

  it('is off without an overall function even when potential is set', () => {
    expect(sha(processWeeklyEvolution(weeklyInput(buildPlayers({ potential: 30 }))))).toBe(BASE.weekly);
    expect(sha(processOffseasonEvolution(offseasonInput(buildPlayers({ potential: 30 }))))).toBe(BASE.offseason);
  });
});

describe('PR J1 potential ceiling: at or above potential', () => {
  it('zero positive weekly or offseason gain; decline output byte-identical to 1510931e', () => {
    const baseWeekly = processWeeklyEvolution(weeklyInput(buildPlayers()));
    const baseOffseason = processOffseasonEvolution(offseasonInput(buildPlayers()));
    expect(positiveDeltaCount(baseWeekly)).toBeGreaterThan(20);
    expect(positiveDeltaCount(baseOffseason)).toBeGreaterThan(20);

    const weekly = processWeeklyEvolution(weeklyInput(buildPlayers({ potential: 30 }), { overallForAttributes: shown }));
    const offseason = processOffseasonEvolution(offseasonInput(buildPlayers({ potential: 30 }), { overallForAttributes: shown }));
    expect(positiveDeltaCount(weekly)).toBe(0);
    expect(positiveDeltaCount(offseason)).toBe(0);
    for (const u of [...weekly.updates, ...offseason.updates]) {
      const player = buildPlayers().find((p) => p.id === u.playerId);
      for (const key of KEYS) expect(u.attributesV2[key]).toBeLessThanOrEqual(player.attributesV2[key]);
    }
    // Negative deltas, the attributes they move and attribute XP: identical to the base engine.
    expect(sha(declineProjection(weekly, { includeXp: true }))).toBe(BASE.weeklyDecline);
    expect(sha(declineProjection(offseason, { includeXp: false }))).toBe(BASE.offseasonDecline);
    expect(declineProjection(weekly, { includeXp: true })).toEqual(declineProjection(baseWeekly, { includeXp: true }));
    expect(declineProjection(offseason, { includeXp: false })).toEqual(declineProjection(baseOffseason, { includeXp: false }));
  });

  it('stops exactly at potential (potential equal to the current displayed overall)', () => {
    const players = buildPlayers().map((p) => ({ ...p, potential: shown(p, p.attributesV2) }));
    const weekly = processWeeklyEvolution(weeklyInput(players, { overallForAttributes: shown }));
    const offseason = processOffseasonEvolution(offseasonInput(players, { overallForAttributes: shown }));
    expect(positiveDeltaCount(weekly)).toBe(0);
    expect(positiveDeltaCount(offseason)).toBe(0);
  });
});

describe('PR J1 potential ceiling: below potential, judged on the calibrated overall', () => {
  const flat = (value) => Object.fromEntries(KEYS.map((k) => [k, value]));

  function youngPlayer(pos, offset, potential) {
    return { id: `cpl-${pos}`, name: `Couple ${pos}`, pos, age: 22, teamId: 1, attributesV2: flat(80), attributeXp: {}, growthHistory: [], v2OvrOffset: offset, potential };
  }

  it('OL/DL (+5 conversion jump, offset -5) are not blocked by their higher raw overall', () => {
    for (const pos of ['OL', 'DL']) {
      const player = youngPlayer(pos, -5, 77); // raw 80, shown 75, potential 77
      expect(calculateRawOverallFromAttributesV2(player, player.attributesV2)).toBe(80);
      expect(shown(player, player.attributesV2)).toBe(75);
      const result = processOffseasonEvolution(offseasonInput([player], { overallForAttributes: shown }));
      const after = shown(player, result.updates[0].attributesV2);
      expect(after).toBeGreaterThan(75); // a raw-overall check (80 >= 77) would have blocked all growth
      expect(after).toBeLessThanOrEqual(77);
    }
  });

  it('WR (-5 conversion jump, offset +5) cannot overshoot potential on the shown overall', () => {
    const player = youngPlayer('WR', 5, 86); // raw 80, shown 85, potential 86
    const uncapped = processOffseasonEvolution(offseasonInput([{ ...player, potential: undefined }], { overallForAttributes: shown }));
    expect(shown(player, uncapped.updates[0].attributesV2)).toBeGreaterThan(86); // real growth would overshoot
    const result = processOffseasonEvolution(offseasonInput([player], { overallForAttributes: shown }));
    const attrs = result.updates[0].attributesV2;
    expect(shown(player, attrs)).toBeLessThanOrEqual(86); // a raw check (raw <= 86) would allow shown 91
    expect(calculateRawOverallFromAttributesV2(player, attrs)).toBeLessThanOrEqual(81);
  });

  it('weekly growth from production is capped on the shown overall too', () => {
    for (const [pos, offset] of [['WR', 5], ['OL', -5], ['QB', 0]]) {
      const player = { ...youngPlayer(pos, offset, null), attributeXp: flat(150) };
      const potential = shown(player, player.attributesV2) + 1;
      // Padding (no attributesV2) widens the league-wide parity guardrail so one
      // player's production growth is not trimmed to +5 net before the ceiling.
      const padding = Array.from({ length: 400 }, (_, i) => ({ id: `pad${i}`, pos: pos, age: 25 }));
      const input = (p) => weeklyInput([p, ...padding], { overallForAttributes: shown, results: buildResults([p]) });
      const free = processWeeklyEvolution(input(player));
      expect(shown(player, free.updates[0].attributesV2)).toBeGreaterThan(potential);
      const capped = processWeeklyEvolution(input({ ...player, potential }));
      const after = shown(player, capped.updates[0].attributesV2);
      expect(after, pos).toBeLessThanOrEqual(potential);
      expect(after, pos).toBeGreaterThan(potential - 2);
      // XP is spent on the earned delta exactly as before (no banking of capped growth).
      expect(capped.updates[0].attributeXp).toEqual(free.updates[0].attributeXp);
    }
  });

  it('capPositiveGainsAtPotential never touches negative deltas', () => {
    const player = youngPlayer('QB', 0, 81);
    const deltas = { ...flat(0), throwAccuracyShort: 4, throwAccuracyDeep: 4, throwPower: -3, decisionMaking: 5, pocketPresence: -2 };
    const capped = capPositiveGainsAtPotential(player, player.attributesV2, deltas, shown);
    expect(capped.throwPower).toBe(-3);
    expect(capped.pocketPresence).toBe(-2);
    expect(Math.max(capped.throwAccuracyShort, capped.throwAccuracyDeep, capped.decisionMaking)).toBeLessThan(5);
    expect(capPositiveGainsAtPotential({ ...player, potential: undefined }, player.attributesV2, deltas, shown)).toBe(deltas);
  });

  it('the attribute-set ceiling (after the coaching multiplier) keeps declines and caps gains', () => {
    const player = youngPlayer('WR', 5, 86);
    const next = { ...player.attributesV2, release: 86, routeRunning: 86, separation: 86, catchInTraffic: 74, ballTracking: 86 };
    const capped = capPositiveAttributeGainsAtPotential(player, player.attributesV2, next, shown);
    expect(capped.catchInTraffic).toBe(74);
    expect(shown(player, capped)).toBeLessThanOrEqual(86);
    expect(capPositiveAttributeGainsAtPotential({ ...player, potential: undefined }, player.attributesV2, next, shown)).toBe(next);
  });
});
