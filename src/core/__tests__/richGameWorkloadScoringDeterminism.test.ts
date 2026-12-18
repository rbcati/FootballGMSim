import { describe, expect, it } from 'vitest';
import { mapOverallToAttributesV2 } from '../migration/attributeMigrator.ts';
import { simulateRichGame } from '../sim/richGameSimulator.ts';

// Determinism only. Workload shares and scoring bands are measured on a full
// seeded 32-team / 17-game season, never on a handful of games.
const roster = (side: 'h' | 'a', base: number) => {
  const groups: Array<[string, number]> = [['QB', 2], ['RB', 3], ['WR', 5], ['TE', 2], ['OL', 6],
    ['EDGE', 3], ['IDL', 3], ['LB', 4], ['CB', 4], ['S', 3], ['K', 1], ['P', 1]];
  return groups.flatMap(([pos, count]) => Array.from({ length: count }, (_, index) => ({
    id: `${side}-${pos}-${index + 1}`, name: `${side} ${pos}${index + 1}`, pos, ovr: base - index * 3,
    ...(pos === 'K' || pos === 'P' ? {} : { depthOrder: index + 1, depthRowKey: pos }),
  })));
};

const payload = (seed: number) => ({
  gameId: `pr-i2-${seed}`, seed, homeTeamId: 1, awayTeamId: 2, weather: 'clear' as const,
  homeOffense: mapOverallToAttributesV2(78, 5.5, `h-off-${seed}`), awayOffense: mapOverallToAttributesV2(76, 5.5, `a-off-${seed}`),
  homeDefense: mapOverallToAttributesV2(75, 5.5, `h-def-${seed}`), awayDefense: mapOverallToAttributesV2(77, 5.5, `a-def-${seed}`),
  homePlayers: roster('h', 80), awayPlayers: roster('a', 78),
});

describe('rich simulator workload + kicking determinism', () => {
  it('replays the exact same scores and box score for the same seed', () => {
    for (const seed of [11, 202, 3033, 40404, 505050, 6060606]) {
      const first = simulateRichGame(payload(seed));
      for (let replay = 0; replay < 3; replay += 1) {
        const again = simulateRichGame(payload(seed));
        expect([again.homeScore, again.awayScore]).toEqual([first.homeScore, first.awayScore]);
        expect(again.quarterScores).toEqual(first.quarterScores);
        expect(again.boxScore).toEqual(first.boxScore);
        expect(again.teamStats).toEqual(first.teamStats);
        expect(again.driveSummary).toEqual(first.driveSummary);
        expect(again).toEqual(first);
      }
    }
  });

  it('replays pre-snap punts, field goals and missed field goals identically', () => {
    const results = new Set<string>();
    for (let seed = 7001; seed <= 7024; seed += 1) {
      const first = simulateRichGame(payload(seed));
      const again = simulateRichGame(payload(seed));
      expect([again.homeScore, again.awayScore]).toEqual([first.homeScore, first.awayScore]);
      expect(again.boxScore).toEqual(first.boxScore);
      expect(again.driveSummary).toEqual(first.driveSummary);
      expect(again).toEqual(first);
      for (const drive of first.driveSummary) results.add(drive.result);
      for (const side of ['home', 'away'] as const) {
        const line = first.teamStats[side];
        const kicker = first.boxScore[side][`${side[0]}-K-1`];
        expect(kicker?.stats.fieldGoalsAttempted ?? 0).toBe(line.fieldGoalsAttempted);
        expect(kicker?.stats.fieldGoalsMade ?? 0).toBe(line.fieldGoalsMade);
        expect(first.driveSummary.filter((d) => d.team === side && d.result === 'MissedFG'))
          .toHaveLength(line.fieldGoalsAttempted - line.fieldGoalsMade);
      }
    }
    for (const result of ['Punt', 'FG', 'MissedFG', 'TD']) expect(results.has(result)).toBe(true);
  });
});
