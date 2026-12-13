import { describe, expect, it } from 'vitest';
import {
  SEASON_ATTRIBUTE_GAIN_CAP,
  hashString32,
  processOffseasonEvolution,
  processWeeklyEvolution,
} from '../evolutionEngine.ts';

const ATTRS = [
  'release', 'routeRunning', 'separation', 'catchInTraffic', 'ballTracking',
  'throwAccuracyShort', 'throwAccuracyDeep', 'throwPower', 'decisionMaking',
  'pocketPresence', 'passBlockFootwork', 'passBlockStrength', 'passRush',
  'pressCoverage', 'zoneCoverage',
];

function baseAttrs(value = 60) {
  return Object.fromEntries(ATTRS.map((key) => [key, value]));
}

function makePlayer(id, overrides = {}) {
  return {
    id,
    age: 22,
    pos: 'QB',
    teamId: 1,
    attributesV2: baseAttrs(60),
    attributeXp: {},
    growthHistory: [],
    ...overrides,
  };
}

// Base-36 string ids, the shape Utils.id() produces in real leagues.
const stringId = (i) => `${(1_000_000 + i * 7919).toString(36)}x${i}`;

const heavyQbLine = { passAtt: 42, passComp: 31, passYd: 390, passTD: 4, interceptions: 0, sacks: 1 };

function weekResults(players) {
  const home = {};
  for (const player of players) home[String(player.id)] = { pos: player.pos, stats: heavyQbLine };
  return [{ home: 1, away: 2, boxScore: { home, away: {} }, teamDriveStats: { home: { explosivePlays: 6 }, away: {} } }];
}

function applyUpdates(players, result) {
  const byId = new Map(players.map((p) => [String(p.id), p]));
  for (const update of result.updates) {
    const player = byId.get(String(update.playerId));
    player.attributesV2 = update.attributesV2;
    player.attributeXp = update.attributeXp;
    player.growthHistory = [...player.growthHistory.slice(-23), update.growthHistoryEntry];
  }
}

describe('PR F: weekly evolution XP ratchet and season cap', () => {
  it('spends XP the parity guardrail trimmed instead of banking it', () => {
    // 100 identical players: the guardrail (15% of the league net) trims most
    // of them, the lowest ids first. Same production must leave the same XP.
    const players = Array.from({ length: 100 }, (_, i) => makePlayer(stringId(i)));
    const result = processWeeklyEvolution({ players, results: weekResults(players), week: 1, seasonId: 's1', seed: 1 });

    const totals = result.updates.map((u) => u.growthHistoryEntry.totalDelta);
    expect(Math.max(...totals)).toBeGreaterThan(Math.min(...totals)); // the guardrail really trimmed some
    const xpRows = new Set(result.updates.map((u) => JSON.stringify(u.attributeXp)));
    expect(xpRows.size).toBe(1);
  });

  it('keeps 18 weeks of heavy production bounded for a 96-player league', () => {
    const players = Array.from({ length: 96 }, (_, i) => makePlayer(stringId(i), { age: 21 + (i % 4) }));
    const start = new Map(players.map((p) => [String(p.id), { ...p.attributesV2 }]));

    for (let week = 1; week <= 18; week += 1) {
      applyUpdates(players, processWeeklyEvolution({ players, results: weekResults(players), week, seasonId: 's1', seed: week }));
    }

    let maxGain = 0;
    for (const player of players) {
      const before = start.get(String(player.id));
      for (const key of ATTRS) maxGain = Math.max(maxGain, player.attributesV2[key] - before[key]);
      // Identical production → identical XP, whichever players the guardrail trimmed.
      const sameAge = players.find((p) => p.age === player.age);
      expect(player.attributeXp).toEqual(sameAge.attributeXp);
    }
    // No attribute rises more than the per-season budget through weekly growth
    // (before PR F a starter added 10–16 points to one attribute in a season).
    expect(maxGain).toBeGreaterThan(0);
    expect(maxGain).toBeLessThanOrEqual(SEASON_ATTRIBUTE_GAIN_CAP);
  });

  it('opens a fresh weekly budget in the next season', () => {
    const player = makePlayer('abc123', {
      growthHistory: [{ seasonId: 's1', week: 9, deltas: { throwPower: SEASON_ATTRIBUTE_GAIN_CAP }, totalDelta: SEASON_ATTRIBUTE_GAIN_CAP }],
      attributeXp: { throwPower: 100 },
    });
    const capped = processWeeklyEvolution({ players: [player], results: weekResults([player]), week: 10, seasonId: 's1', seed: 3 });
    expect(capped.updates[0].growthHistoryEntry.deltas.throwPower ?? 0).toBeLessThanOrEqual(0);
    // The withheld growth's XP is spent, not banked for later.
    expect(capped.updates[0].attributeXp.throwPower).toBeLessThan(100);

    const nextSeason = processWeeklyEvolution({ players: [player], results: weekResults([player]), week: 1, seasonId: 's2', seed: 3 });
    expect(nextSeason.updates[0].growthHistoryEntry.deltas.throwPower).toBeGreaterThan(0);
  });
});

describe('PR F: offseason evolution', () => {
  it('draws noise per attribute and per player for string ids', () => {
    const players = Array.from({ length: 12 }, (_, i) => makePlayer(stringId(i), { age: 30 }));
    const result = processOffseasonEvolution({ players, seasonId: 2026, seed: 4242 });
    const deltaRows = players.map((p) => {
      const update = result.updates.find((u) => u.playerId === String(p.id));
      return ATTRS.map((key) => update?.growthHistoryEntry.deltas[key] ?? 0);
    });

    // Within a player the 15 attributes no longer move in lockstep...
    for (const row of deltaRows) expect(new Set(row).size).toBeGreaterThan(1);
    // ...and identical players with different string ids get different patches.
    expect(new Set(deltaRows.map((row) => row.join(','))).size).toBe(players.length);
  });

  it('hashes string seeds deterministically (FNV-1a)', () => {
    expect(hashString32('abc')).toBe(hashString32('abc'));
    expect(hashString32('abc')).not.toBe(hashString32('abd'));
    expect(hashString32('')).toBe(0x811c9dc5);
  });

  it('shares the season budget with the weekly gains it closes', () => {
    const player = makePlayer('qb-star', {
      age: 22,
      growthHistory: [
        // Last offseason (week 0) and older entries are not part of this season.
        { seasonId: 's0', week: 12, deltas: { throwPower: 6, decisionMaking: 6 }, totalDelta: 12 },
        { seasonId: 2025, week: 0, deltas: { throwPower: 3 }, totalDelta: 3 },
        { seasonId: 's1', week: 4, deltas: { throwPower: 4, throwAccuracyShort: 2 }, totalDelta: 6 },
        { seasonId: 's1', week: 9, deltas: { throwPower: 2, throwAccuracyShort: 2 }, totalDelta: 4 },
      ],
    });
    const result = processOffseasonEvolution({ players: [player], seasonId: 2026, seed: 7, teamFocusByTeamId: { 1: { staffQuality: 100 } } });
    const deltas = result.updates[0].growthHistoryEntry.deltas;
    expect(deltas.throwPower ?? 0).toBeLessThanOrEqual(0); // +6 already booked this season
    expect(deltas.throwAccuracyShort ?? 0).toBeLessThanOrEqual(SEASON_ATTRIBUTE_GAIN_CAP - 4);
    // decisionMaking's +6 was last season: this offseason may still grow it.
    expect(deltas.decisionMaking ?? 0).toBeGreaterThan(0);
  });
});
