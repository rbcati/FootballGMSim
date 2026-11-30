/**
 * The Super Bowl is played at a neutral site: the simulator must not apply the
 * ordinary home-field advantage to its designated home team. The schedule row
 * carries neutralSite:true (core/playoffs/playoffBracket.js) and the worker
 * passes it through the week pairing into simulateBatch → simulateMatchup.
 */
import { describe, expect, it } from 'vitest';
import { Utils } from '../../src/core/utils.js';
import { simulateMatchup, simulateBatch } from '../../src/core/game-simulator.js';
import { Constants } from '../../src/core/constants.js';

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
});
