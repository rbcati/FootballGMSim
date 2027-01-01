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

  it.each([
    ['no stored legacy keys', {}],
    ['stored legacy keys', { offPlanId: 'AGGRESSIVE_PASSING', defPlanId: 'BLITZ_HEAVY', riskId: 'AGGRESSIVE' }],
  ])('saves schemes and sliders only, with %s', (_label, legacy) => {
    const actions = { updateStrategy: vi.fn() };
    const teams = league.teams.map((team) => (team.id === 1 ? { ...team, strategies: { ...team.strategies, ...legacy } } : team));
    render(<GamePlanScreen league={{ ...league, teams }} actions={actions} />);
    fireEvent.click(screen.getByRole('button', { name: /Smashmouth/ }));
    fireEvent.click(screen.getByRole('button', { name: /Save Game Plan/i }));

    expect(actions.updateStrategy).toHaveBeenCalledTimes(1);
    expect(actions.updateStrategy).toHaveBeenCalledWith({
      offSchemeId: 'SMASHMOUTH',
      defSchemeId: 'COVER_2',
      gamePlan: { runPassBalance: 50, aggressionLevel: 50, deepShortBalance: 50, blitzFrequency: 30 },
    });
  });

  it('gives every plan slider the shared visible style', () => {
    render(<GamePlanScreen league={league} actions={{ updateStrategy: vi.fn() }} />);
    const sliders = screen.getAllByRole('slider');
    expect(sliders.length).toBeGreaterThanOrEqual(4);
    for (const slider of sliders) {
      expect(slider.className).toBe('app-range-slider');
      expect(slider.style.getPropertyValue('--range-color')).not.toBe('');
    }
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
    const brief = screen.getByLabelText('Tactical brief').textContent;
    expect(brief).toMatch(/so there is no game to plan for/);
    expect(brief).not.toMatch(/matchup lock|opponent data yet|sim penalties/i);
  });

  it('keeps the TBD fallback when playoffSeeds are missing', () => {
    render(<GamePlanScreen league={{ ...playoffs, playoffSeeds: null }} />);
    expect(hero()).toContain('No opponent locked yet');
    expect(hero()).toContain('TBD');
  });
});
