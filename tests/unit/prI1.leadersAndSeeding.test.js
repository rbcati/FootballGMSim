import { describe, expect, it } from 'vitest';
import { leaderTeamAbbr, leaderTeamAbbrMap } from '../../src/core/leaders/leaderTeamAbbr.js';
import { buildPlayoffSeedMap, seedConferencePlayoffField } from '../../src/core/playoffs/playoffSeeding.js';
import { getConferenceRankings } from '../../src/ui/components/StandingsCenter.jsx';
import { prepareStandingsView } from '../../src/views/standingsView.js';

describe('leader team abbreviations', () => {
  const teams = [
    { id: 0, abbr: 'BUF' },
    { id: 1, abbr: 'MIA' },
  ];
  const map = leaderTeamAbbrMap(teams);

  it('resolves teamId 0 and a non-zero id, and keeps a null id as FA', () => {
    expect(leaderTeamAbbr(map, 0)).toBe('BUF');
    expect(leaderTeamAbbr(map, 1)).toBe('MIA');
    expect(leaderTeamAbbr(map, null)).toBe('FA');
    expect(leaderTeamAbbr(map, undefined)).toBe('FA');
    expect(leaderTeamAbbr(map, 99)).toBe('FA');
  });
});

function team(id, abbr, conf, div, wins, losses, ptsFor, ptsAgainst) {
  return { id, abbr, conf, div, wins, losses, ties: 0, ptsFor, ptsAgainst };
}

/**
 * Season-shaped tie: equal wins inside a division, different point differential.
 * AFC West LV +49 must outrank KC -39. NFC West LAR +80 must outrank SF +39.
 */
function tiedField() {
  return [
    team('PIT', 'PIT', 0, 1, 12, 5, 499, 471),
    team('CLE', 'CLE', 0, 1, 10, 7, 467, 379),
    team('CIN', 'CIN', 0, 1, 9, 8, 479, 483),
    team('BAL', 'BAL', 0, 1, 7, 10, 432, 490),
    team('IND', 'IND', 0, 2, 11, 6, 494, 427),
    team('TEN', 'TEN', 0, 2, 10, 7, 447, 405),
    team('NE', 'NE', 0, 0, 9, 8, 483, 450),
    team('NYJ', 'NYJ', 0, 0, 9, 8, 461, 516),
    team('BUF', 'BUF', 0, 0, 7, 10, 498, 508),
    team('LV', 'LV', 0, 3, 8, 9, 433, 384),
    team('KC', 'KC', 0, 3, 8, 9, 406, 445),
    team('NYG', 'NYG', 1, 0, 13, 4, 547, 414),
    team('WAS', 'WAS', 1, 0, 11, 6, 477, 369),
    team('NO', 'NO', 1, 2, 12, 5, 436, 441),
    team('CAR', 'CAR', 1, 2, 10, 7, 466, 511),
    team('MIN', 'MIN', 1, 1, 11, 6, 523, 416),
    team('LAR', 'LAR', 1, 3, 11, 6, 499, 419),
    team('SF', 'SF', 1, 3, 11, 6, 485, 446),
  ];
}

function pictureSeeds(teams, conf) {
  const rankings = getConferenceRankings(teams, conf);
  return [...rankings.divWinnerList, ...rankings.wildcards].slice(0, 7).map((row) => row.abbr);
}

describe('playoff seeding parity (Option A)', () => {
  const teams = tiedField();
  const expected = {
    0: ['PIT', 'IND', 'NE', 'LV', 'CLE', 'TEN', 'CIN'],
    1: ['NYG', 'NO', 'MIN', 'LAR', 'WAS', 'SF', 'CAR'],
  };

  it('gives Playoff Picture and generatePlayoffWeek19 the same 7 seeds in each conference', () => {
    const bracket = buildPlayoffSeedMap(teams);
    for (const conf of [0, 1]) {
      const fromBracket = bracket[conf].map((seed) => seed.teamId);
      const fromPicture = pictureSeeds(teams, conf);
      const fromView = prepareStandingsView({ teams }).playoffPicture
        .find((row) => row.conf === conf).seeds.map((seed) => seed.abbr);
      expect(fromPicture).toEqual(expected[conf]);
      expect(fromBracket).toEqual(expected[conf]);
      expect(fromView).toEqual(expected[conf]);
      expect(fromPicture).toEqual(fromBracket);
    }
  });

  it('keeps the better point differential as the division winner when wins are equal', () => {
    const west = seedConferencePlayoffField(teams.filter((row) => row.conf === 0 && row.div === 3));
    expect(west.divisionWinners.map((row) => row.abbr)).toEqual(['LV']);
    expect(west.wildCards.map((row) => row.abbr)).toContain('KC');
    const nfcWest = seedConferencePlayoffField(teams.filter((row) => row.conf === 1 && row.div === 3));
    expect(nfcWest.divisionWinners.map((row) => row.abbr)).toEqual(['LAR']);
    expect(nfcWest.wildCards.map((row) => row.abbr)).toContain('SF');
  });
});
