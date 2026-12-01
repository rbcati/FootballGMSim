/**
 * The Super Bowl is played at a neutral site: the simulator must not apply the
 * ordinary home-field advantage to its designated home team. The schedule row
 * carries neutralSite:true (core/playoffs/playoffBracket.js) and the worker
 * passes it through the week pairing into simulateBatch → simulateMatchup.
 */
import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { Utils } from '../../src/core/utils.js';
import { simulateMatchup, simulateBatch } from '../../src/core/game-simulator.js';
import { Constants } from '../../src/core/constants.js';
import { simulateRichGame } from '../../src/core/sim/richGameSimulator.ts';
import { loadWorkerModule } from '../../src/testSupport/dynastySoakRunner.js';

function makeTeam(id) {
  const slots = [
    ['QB', 82], ['QB', 70], ['RB', 76], ['RB', 71], ['WR', 79], ['WR', 75], ['WR', 72], ['TE', 74],
    ['OL', 73], ['OL', 72], ['OL', 71], ['DL', 77], ['DL', 74], ['LB', 76], ['LB', 73], ['CB', 75], ['CB', 72], ['S', 74],
  ];
  return { id, abbr: `T${id}`, roster: slots.map(([pos, ovr], i) => ({ id: id * 100 + i, pos, ovr })) };
}

describe('Super Bowl neutral site', () => {
  it('applies no home-field advantage to a neutral-site game and the normal one otherwise', () => {
    const league = { teams: [makeTeam(1), makeTeam(2)], globalSeed: 7 };
    Utils.setSeed(7);
    const neutral = simulateMatchup(league.teams[0], league.teams[1], { league, isPlayoff: true, neutralSite: true });
    Utils.setSeed(7);
    const home = simulateMatchup(league.teams[0], league.teams[1], { league, isPlayoff: true });
    expect(neutral.simFactors.matchup.homeFieldAdvantage).toBe(0);
    expect(home.simFactors.matchup.homeFieldAdvantage).toBe(Constants.SIMULATION.HOME_ADVANTAGE);
    expect(home.simFactors.matchup.homeFieldAdvantage).toBeGreaterThan(0);
  });

  it('simulateBatch carries a pairing\'s neutralSite flag into the game simulation', () => {
    // Fresh league objects per call: simulateBatch records results on the league.
    const run = (pairExtra) => {
      const league = { teams: [makeTeam(1), makeTeam(2)], globalSeed: 11, week: 22 };
      Utils.setSeed(11);
      return simulateBatch([{ home: league.teams[0], away: league.teams[1], week: 22, ...pairExtra }], { league, isPlayoff: true })[0];
    };
    const neutral = run({ neutralSite: true });
    const regular = run({});
    expect(neutral.simFactors.matchup.homeFieldAdvantage).toBe(0);
    expect(regular.simFactors.matchup.homeFieldAdvantage).toBe(Constants.SIMULATION.HOME_ADVANTAGE);
  });

  // The rich engine (useNewSimulationEngine, on by default) builds its own
  // matchups from league._weekGames; the flag must survive that rebuild.
  it('buildWeekMatchupsFromLeague carries neutralSite into the rich-engine matchup', async () => {
    const { buildWeekMatchupsFromLeague } = await loadWorkerModule();
    const team = (id) => ({ id, abbr: `T${id}`, ovr: 80, roster: [] });
    const league = { _weekGames: [
      { home: team(1), away: team(2), week: 22, neutralSite: true },
      { home: team(3), away: team(4), week: 22 },
    ] };
    const { matchups } = buildWeekMatchupsFromLeague(league, { currentSeasonId: 1 }, 22);
    expect(matchups.map((m) => m.neutralSite === true)).toEqual([true, false]);
  }, 60000);

  it('the rich simulator drops the per-game home edge for a neutral-site game', () => {
    const attrs = {
      throwAccuracyShort: 75, throwAccuracyDeep: 70, throwPower: 72, release: 74,
      routeRunning: 73, separation: 71, catchInTraffic: 70, ballTracking: 72,
      decisionMaking: 74, pocketPresence: 73, passBlockFootwork: 70, passBlockStrength: 71,
      passRush: 70, pressCoverage: 68, zoneCoverage: 69, tackleStrength: 70,
      runBlockStrength: 70, runBlockFootwork: 70, speedRating: 72, agilityRating: 71,
    };
    const payload = (seed, extra = {}) => ({
      gameId: `sb-${seed}`, seed, homeTeamId: 1, awayTeamId: 2,
      homeOffense: { ...attrs }, awayOffense: { ...attrs }, homeDefense: { ...attrs }, awayDefense: { ...attrs },
      ...extra,
    });
    const score = (g) => `${g.homeScore}-${g.awayScore}`;
    let changed = 0;
    for (let seed = 1; seed <= 20; seed += 1) {
      // Same seed, same flag → same game (the edge draw is still consumed).
      expect(score(simulateRichGame(payload(seed, { neutralSite: true })))).toBe(score(simulateRichGame(payload(seed, { neutralSite: true }))));
      if (score(simulateRichGame(payload(seed, { neutralSite: true }))) !== score(simulateRichGame(payload(seed)))) changed += 1;
    }
    // A non-zero home edge is drawn for every regular game, so the flag must change some results.
    expect(changed).toBeGreaterThan(0);
  });
});
