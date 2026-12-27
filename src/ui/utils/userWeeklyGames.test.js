import { describe, expect, it } from 'vitest';
import { getNextUserGame, getPreviousUserGame, getUserPlayoffStatus } from './userWeeklyGames.js';
import { getNextGame } from './weeklyPrep.js';

const league = {
  year: 2026,
  week: 1,
  userTeamId: 1,
  teams: [{ id: 1, abbr: 'BAL' }, { id: 2, abbr: 'CLE' }, { id: 3, abbr: 'HOU' }],
  schedule: { weeks: [
    { week: 1, games: [{ id: 'wk1', home: 1, away: 2, played: false }] },
    { week: 2, games: [{ id: 'wk2', home: 3, away: 1, played: false }] },
  ] },
};

describe('canonical user weekly games', () => {
  it('gives HQ/prep and Team the identical Week 1 opponent', () => {
    const canonical = getNextUserGame(league);
    const hqPrep = getNextGame(league);
    expect(canonical).toMatchObject({ week: 1, isHome: true, oppId: 2, opp: { abbr: 'CLE' } });
    expect(hqPrep).toMatchObject({ week: canonical.week, oppId: canonical.oppId });
  });

  it('does not mistake a valid nested matchup for an empty schedule', () => {
    expect(getNextUserGame(league)).not.toBeNull();
  });

  it('selects only played games as previous results', () => {
    expect(getPreviousUserGame(league)).toBeNull();
    const completed = structuredClone(league);
    completed.schedule.weeks[0].games[0].played = true;
    expect(getPreviousUserGame(completed)).toMatchObject({ week: 1, oppId: 2 });
  });

  it('uses the canonical indexed final when the schedule still says unplayed', () => {
    const stale = {
      ...league,
      gameById: { wk1: { id: 'wk1', home: 1, away: 2, homeScore: 24, awayScore: 17 } },
    };
    expect(getPreviousUserGame(stale)).toMatchObject({ id: 'wk1', week: 1, oppId: 2, isCompleted: true, homeScore: 24 });
    expect(getNextUserGame(stale)).toMatchObject({ id: 'wk2', week: 2, oppId: 3 });
    expect(getNextGame(stale)).toMatchObject({ id: 'wk2', week: 2, oppId: 3 });
  });
});

describe('getUserPlayoffStatus', () => {
  const playoffSeeds = {
    0: [{ teamId: 1, seed: 1, conf: 0 }, { teamId: 2, seed: 2, conf: 0 }, { teamId: 7, seed: 7, conf: 0 }],
    1: [{ teamId: 21, seed: 1, conf: 1 }],
  };
  const wildCard = (extra = {}) => ({ week: 19, games: [{ id: 'wc', home: 2, away: 7, played: false, ...extra }] });
  const playoffs = (userTeamId, { week = 19, weeks = [wildCard()], ...rest } = {}) => ({
    phase: 'playoffs', year: 2026, week, userTeamId, teams: [], playoffSeeds, schedule: { weeks }, ...rest,
  });
  const final = { played: true, homeScore: 24, awayScore: 17 };

  it('is missed for an unseeded team in any round', () => {
    expect(getUserPlayoffStatus(playoffs(9))).toBe('missed');
    expect(getUserPlayoffStatus(playoffs(9, { week: 22 }))).toBe('missed');
  });

  it('is bye, not eliminated, for the #1 seed in the Wild Card round only', () => {
    expect(getUserPlayoffStatus(playoffs(1))).toBe('bye');
    expect(getUserPlayoffStatus(playoffs(1, {
      week: 20,
      weeks: [wildCard(final), { week: 20, games: [{ id: 'div', home: 1, away: 2, played: false }] }],
    }))).toBe('active');
  });

  it('is active with a pending game, and after winning before the next round is set', () => {
    expect(getUserPlayoffStatus(playoffs(2))).toBe('active');
    expect(getUserPlayoffStatus(playoffs('7'))).toBe('active');
    expect(getUserPlayoffStatus(playoffs(2, { weeks: [wildCard(final)] }))).toBe('active');
  });

  it('is eliminated after a playoff loss, home or away, and in later rounds', () => {
    expect(getUserPlayoffStatus(playoffs(7, { weeks: [wildCard(final)] }))).toBe('eliminated');
    expect(getUserPlayoffStatus(playoffs(2, { weeks: [wildCard({ ...final, homeScore: 3 })] }))).toBe('eliminated');
    const weeks = [wildCard(final), { week: 20, games: [{ id: 'div', home: 1, away: 2, played: false }] }];
    expect(getUserPlayoffStatus(playoffs(7, { week: 20, weeks }))).toBe('eliminated');
  });

  it('is eliminated when a later round is set without the team, even if the loss has no score', () => {
    const weeks = [wildCard({ played: true }), { week: 20, games: [{ id: 'div', home: 1, away: 2, played: false }] }];
    expect(getUserPlayoffStatus(playoffs(7, { week: 20, weeks }))).toBe('eliminated');
  });

  it('ignores regular-season losses', () => {
    const weeks = [{ week: 18, games: [{ id: 'reg', home: 7, away: 2, ...final }] }, wildCard()];
    expect(getUserPlayoffStatus(playoffs(2, { weeks }))).toBe('active');
  });

  it('is null without playoffSeeds, outside the playoffs, or without bracket data', () => {
    for (const seeds of [undefined, null, {}, { 0: [] }]) {
      expect(getUserPlayoffStatus(playoffs(9, { playoffSeeds: seeds }))).toBeNull();
    }
    expect(getUserPlayoffStatus(playoffs(9, { phase: 'offseason_resign' }))).toBeNull();
    expect(getUserPlayoffStatus(playoffs(2, { weeks: [] }))).toBeNull();
    expect(getUserPlayoffStatus(playoffs(null))).toBeNull();
    expect(getUserPlayoffStatus(null)).toBeNull();
  });
});
