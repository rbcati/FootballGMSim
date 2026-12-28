/** @vitest-environment jsdom */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import GamePlanScreen from '../GamePlanScreen.jsx';
import { getWeeklyPrepProgress } from '../../utils/weeklyPrep.js';

const league = {
  activeLeagueId: 'league-game-plan',
  year: 2026,
  week: 13,
  seasonId: 's13',
  phase: 'regular',
  userTeamId: 1,
  teams: [
    {
      id: 1,
      city: 'Chicago',
      name: 'Bears',
      abbr: 'CHI',
      wins: 7,
      losses: 5,
      offenseRating: 80,
      defenseRating: 78,
      strategies: { offSchemeId: 'WEST_COAST', defSchemeId: 'COVER_2' },
      roster: [{ id: 10, injuryWeeksRemaining: 2 }],
    },
    { id: 2, city: 'Detroit', name: 'Lions', abbr: 'DET', wins: 9, losses: 3, offenseRating: 86, defenseRating: 85, roster: [] },
  ],
  schedule: { weeks: [{ week: 13, games: [{ id: 'g13', home: 1, away: 2, played: false }] }] },
};

describe('GamePlanScreen', () => {
  beforeEach(() => localStorage.clear());
  afterEach(cleanup);

  it('shows HQ-aligned tactical recommendations and dispatches strategy save', () => {
    const actions = { updateStrategy: vi.fn() };
    render(<GamePlanScreen league={league} actions={actions} onNavigate={vi.fn()} />);

    expect(screen.getByText(/Tactical Brief/i)).toBeTruthy();
    expect(screen.getByText(/Attack Plan/i)).toBeTruthy();
    expect(screen.getByText(/Defensive Priority/i)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /Save Game Plan/i }));

    expect(actions.updateStrategy).toHaveBeenCalledWith(expect.objectContaining({
      offSchemeId: 'WEST_COAST',
      defSchemeId: 'COVER_2',
      gamePlan: expect.objectContaining({ runPassBalance: expect.any(Number) }),
    }));
    expect(screen.getByText(/Plan saved for Week 13/i)).toBeTruthy();
    expect(getWeeklyPrepProgress(league).planReviewed).toBe(true);
  });

  it('renders missing opponent fallback safely', () => {
    const noOpp = { ...league, schedule: { weeks: [] } };
    render(<GamePlanScreen league={noOpp} actions={{ updateStrategy: vi.fn() }} />);
    expect(screen.getByText(/No opponent locked yet/i)).toBeTruthy();
  });

  it('preserves persisted save-owned game-plan values when saved unchanged', () => {
    const actions = { updateStrategy: vi.fn() };
    const persistedLeague = {
      ...league,
      teams: league.teams.map((team) => team.id === league.userTeamId ? {
        ...team,
        strategies: {
          ...team.strategies,
          gamePlan: {
            runPassBalance: 57,
            aggressionLevel: 48,
            deepShortBalance: 39,
            blitzFrequency: 42,
            kickReturn: 'aggressive',
            puntReturn: 'fair_catch',
            coverage: 'protect_lead',
          },
        },
      } : team),
    };

    render(<GamePlanScreen league={persistedLeague} actions={actions} />);
    fireEvent.click(screen.getByRole('button', { name: /Save Game Plan/i }));

    expect(actions.updateStrategy).toHaveBeenCalledWith(expect.objectContaining({
      gamePlan: {
        runPassBalance: 57,
        aggressionLevel: 48,
        deepShortBalance: 39,
        blitzFrequency: 42,
        kickReturn: 'aggressive',
        puntReturn: 'fair_catch',
        coverage: 'protect_lead',
      },
    }));
  });
});

describe('GamePlanScreen in the playoffs', () => {
  beforeEach(() => localStorage.clear());
  afterEach(cleanup);

  const playoffs = {
    ...league,
    phase: 'playoffs',
    week: 19,
    playoffSeeds: { 0: [{ teamId: 2, seed: 2 }, { teamId: 3, seed: 7 }] },
    schedule: { weeks: [{ week: 19, games: [{ id: 'wc', home: 2, away: 3, played: false }] }] },
  };
  const hero = () => screen.getByLabelText('Game plan hero').textContent;

  it.each([
    ['Missed the playoffs', playoffs],
    ['First-round bye', { ...playoffs, playoffSeeds: { 0: [{ teamId: 1, seed: 1 }] } }],
    ['Eliminated', { ...playoffs, playoffSeeds: { 0: [{ teamId: 1, seed: 2 }] }, schedule: { weeks: [{ week: 19, games: [{ id: 'wc', home: 1, away: 2, played: true, homeScore: 10, awayScore: 20 }] }] } }],
  ])('shows "%s" without a TBD 0-0 opponent', (label, value) => {
    render(<GamePlanScreen league={value} />);
    expect(hero()).toContain(label);
    expect(hero()).not.toMatch(/TBD|0-0|No opponent locked yet/);
  });

  it('keeps the TBD fallback when playoffSeeds are missing', () => {
    render(<GamePlanScreen league={{ ...playoffs, playoffSeeds: null }} />);
    expect(hero()).toContain('No opponent locked yet');
    expect(hero()).toContain('TBD');
  });
});
