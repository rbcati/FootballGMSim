import { describe, expect, it } from 'vitest';
import { buildGamePlanScreenModel } from './gamePlanScreenModel.js';

describe('buildGamePlanScreenModel', () => {
  it('derives opponent matchup context and tactical brief', () => {
    const league = {
      week: 8,
      seasonId: 's8',
      userTeamId: 1,
      teams: [
        { id: 1, abbr: 'CHI', wins: 4, losses: 3, offenseRating: 85, defenseRating: 81, strategies: { offSchemeId: 'WEST_COAST', defSchemeId: 'COVER_2' } },
        { id: 2, abbr: 'DET', wins: 5, losses: 2, offenseRating: 83, defenseRating: 79 },
      ],
      schedule: { weeks: [{ week: 8, games: [{ home: 1, away: 2, played: false }] }] },
    };

    const model = buildGamePlanScreenModel({ league, prepProgress: { planReviewed: false } });
    expect(model.matchupHeadline).toContain('Home matchup vs DET');
    expect(model.userRatings.offense).toBe(85);
    expect(model.opponentRatings.defense).toBe(79);
    expect(model.tacticalBrief.length).toBeGreaterThan(0);
  });

  it('returns safe fallback without opponent or malformed data', () => {
    const model = buildGamePlanScreenModel({ league: { week: 2, teams: [{ id: 5 }], userTeamId: 5, schedule: { weeks: [] } } });
    expect(model.hasOpponent).toBe(false);
    expect(model.matchupHeadline).toBe('No opponent locked yet');
    expect(model.impactSummary).toBe('No upcoming game on your schedule.');
    expect(model.tacticalBrief[0].title).toBe('Attack Plan');
    expect(model.strategySummary.offSchemeId).toBe('WEST_COAST');
  });
});

const playoffLeague = (userTeamId, overrides = {}) => ({
  week: 19,
  phase: 'playoffs',
  seasonId: 's1',
  userTeamId,
  teams: [{ id: 1, abbr: 'CHI', wins: 14, losses: 3 }, { id: 2, abbr: 'DET', wins: 10, losses: 7 }, { id: 3, abbr: 'GB', wins: 9, losses: 8 }, { id: 4, abbr: 'MIN', wins: 4, losses: 13 }],
  playoffSeeds: { 0: [{ teamId: 1, seed: 1 }, { teamId: 2, seed: 2 }, { teamId: 3, seed: 7 }] },
  schedule: { weeks: [{ week: 19, games: [{ id: 'wc', home: 2, away: 3, played: false }] }] },
  ...overrides,
});
const wildCardFinal = { weeks: [{ week: 19, games: [{ id: 'wc', home: 2, away: 3, played: true, homeScore: 24, awayScore: 17 }] }] };

describe('buildGamePlanScreenModel in the playoffs', () => {
  it.each([
    ['missed', playoffLeague(4), 'Missed the playoffs', 'Your team missed the playoffs, so there is no game to plan for.'],
    ['eliminated', playoffLeague(3, { schedule: wildCardFinal }), 'Eliminated', 'Your team is out of the playoffs, so there is no game to plan for.'],
    ['bye', playoffLeague(1), 'First-round bye', 'Your team has a first-round bye, so there is no game to plan for this week.'],
  ])('%s shows its status and hides the opponent', (_status, league, headline, impactSummary) => {
    expect(buildGamePlanScreenModel({ league })).toMatchObject({ matchupHeadline: headline, impactSummary, hideOpponent: true, hasOpponent: false });
  });

  it('keeps the matchup when active and the old fallback when the status is unknown', () => {
    expect(buildGamePlanScreenModel({ league: playoffLeague(2) })).toMatchObject({ matchupHeadline: 'Home matchup vs GB', hideOpponent: false });
    expect(buildGamePlanScreenModel({ league: playoffLeague(4, { playoffSeeds: null }) })).toMatchObject({ matchupHeadline: 'No opponent locked yet', hideOpponent: false });
  });
});
