/** @vitest-environment jsdom */
import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToString } from 'react-dom/server';
import { cleanup, fireEvent, render } from '@testing-library/react';
import GameDetailScreen from './GameDetailScreen.jsx';

vi.mock('../hooks/useStableRouteRequest.js', () => ({ default: vi.fn(() => ({ data: null, loading: false, error: null })) }));
import useStableRouteRequest from '../hooks/useStableRouteRequest.js';

const league = {
  id: 'league-test',
  seasonId: 2031,
  week: 4,
  userTeamId: 1,
  teams: [
    { id: 1, abbr: 'PIT', name: 'Pittsburgh' },
    { id: 2, abbr: 'CLE', name: 'Cleveland' },
  ],
  schedule: {
    weeks: [
      {
        week: 3,
        games: [
          {
            gameId: '2031_w3_1_2',
            id: '2031_w3_1_2',
            homeId: 1,
            awayId: 2,
            homeScore: 0,
            awayScore: 0,
            played: true,
          },
        ],
      },
    ],
  },
};

const archiveGame = {
  gameId: '2031_w3_1_2',
  id: '2031_w3_1_2',
  seasonId: 2031,
  week: 3,
  homeId: 1,
  awayId: 2,
  homeScore: 27,
  awayScore: 10,
  played: true,
  teamStats: { home: { passYards: 250 }, away: { passYards: 180 } },
  playerStats: {
    home: { 11: { name: 'PIT QB', stats: { passAtt: 30, passYd: 250, passTD: 2 } } },
    away: { 22: { name: 'CLE QB', stats: { passAtt: 28, passYd: 180, passTD: 1 } } },
  },
};


describe('GameDetailScreen canonical title and prep context', () => {
  beforeEach(() => {
    vi.mocked(useStableRouteRequest).mockReturnValue({ data: null, loading: false, error: null });
  });

  it('shows an anchored recovery surface (not a placeholder final) when no game data resolves', () => {
    const html = renderToString(
      <GameDetailScreen
        gameId="2031_w1_1_2"
        league={{ seasonId: '2031' }}
        actions={{ getBoxScore: async () => ({ game: null }) }}
      />,
    );

    expect(html).toContain('Game Book unavailable');
    expect(html).toContain('game-book-recovery-return');
    // Never renders a fabricated 0-0 / placeholder final for a missing game.
    expect(html).not.toContain('finished tied');
    expect(html).not.toContain('AWAY 0');
    expect(html).not.toContain('Completed Game Detail');
  });

  it('makes no pregame plan, practice or injury claim from the current team state', () => {
    // Every marker the old strip read is present; all of them describe today, not kickoff.
    const { getByTestId, container } = render(
      <GameDetailScreen
        gameId="2031_w3_1_2"
        league={{
          ...league,
          teams: [{
            ...league.teams[0],
            strategies: { gamePlan: { runPassBalance: 55 } },
            weeklyDevelopmentFocus: { stamp: '2031:3', positionGroups: ['qb'] },
            roster: [{ id: 4, injuryWeeksRemaining: 2 }],
          }, league.teams[1]],
          gameById: { '2031_w3_1_2': archiveGame },
        }}
        actions={{}}
      />,
    );

    const summary = getByTestId('game-book-decision-summary');
    expect(summary.textContent).toMatch(/Next Steps/);
    expect(summary.querySelectorAll('dl, dt, dd')).toHaveLength(0);
    expect(container.textContent).not.toMatch(/Preparation Context|Not recorded|before kickoff|entering the week|No pregame|No weekly practice log/i);
    cleanup();
  });

  it('keeps the decision summary when nothing about the week is known', () => {
    const html = renderToString(
      <GameDetailScreen
        gameId="2031_w3_1_2"
        league={{ ...league, schedule: { weeks: [] }, gameById: { '2031_w3_1_2': archiveGame } }}
        actions={{}}
      />,
    );

    expect(html).toContain('data-testid="game-book-decision-summary"');
    expect(html).not.toContain('No completed user game available yet.');
    expect(html).not.toContain('Not recorded');
  });

  it('shows the recovery surface for an unplayed schedule row instead of a fake 0-0 tie', () => {
    // The requested id matches a serialized upcoming game: played=false with
    // Int32Array-default 0-0 scores. This must never render as a final.
    const html = renderToString(
      <GameDetailScreen
        gameId="2031_w5_1_2"
        league={{
          seasonId: '2031',
          teams: league.teams,
          schedule: {
            weeks: [{
              week: 5,
              games: [{
                gameId: '2031_w5_1_2',
                id: '2031_w5_1_2',
                homeId: 1,
                awayId: 2,
                homeScore: 0,
                awayScore: 0,
                played: false,
              }],
            }],
          },
        }}
        actions={{ getBoxScore: async () => ({ game: null }) }}
      />,
    );

    expect(html).toContain('Game Book unavailable');
    expect(html).not.toContain('finished tied');
    expect(html).not.toContain('0 - 0');
  });

  it('renders an explicit empty state when no game is selected', () => {
    const html = renderToString(
      <GameDetailScreen
        gameId={null}
        league={{ seasonId: '2031' }}
        actions={{}}
      />,
    );

    expect(html).toContain('No completed game selected yet.');
    expect(html).toContain('No game selected');
  });
});

describe('GameDetailScreen score source of truth', () => {
  beforeEach(() => {
    cleanup();
    vi.mocked(useStableRouteRequest).mockReturnValue({ data: archiveGame, loading: false, error: null });
  });

  it('uses the archived final score for both header summary and Game Book detail when schedule state is stale', () => {
    const { getByTestId, container } = render(
      <GameDetailScreen
        gameId="2031_w3_1_2"
        league={league}
        actions={{ getBoxScore: vi.fn() }}
        onBack={vi.fn()}
      />,
    );

    expect(container.querySelectorAll('[data-testid="game-book-score-hero"]')).toHaveLength(1);
    expect(container.textContent).toContain('CLE 10 - 27 PIT');
    expect(getByTestId('game-book-final-score').textContent).toBe('CLE 10 - 27 PIT');
    expect(container.textContent).not.toContain('CLE 0 - 0 PIT');
    expect(container.textContent).not.toContain('finished tied');
  });

  it('renders one return control and leaves score identity to the BoxScore hero', () => {
    const onBack = vi.fn();
    const { getByTestId, queryAllByTestId } = render(
      <GameDetailScreen
        gameId="2031_w3_1_2"
        league={league}
        actions={{ getBoxScore: vi.fn() }}
        onBack={onBack}
      />,
    );

    expect(getByTestId('game-book-return-bar').textContent).toContain('Wk 3 Game Book');
    expect(queryAllByTestId('game-book-return')).toHaveLength(1);
    expect(queryAllByTestId('game-book-score-hero')).toHaveLength(1);
    expect(queryAllByTestId('game-book-close')).toHaveLength(0);

    fireEvent.click(getByTestId('game-book-return'));
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it('keeps the compact next-week action inside Summary and uses canonical navigation ownership', () => {
    const onNavigate = vi.fn();
    const { getByTestId, queryAllByTestId, queryByText } = render(
      <GameDetailScreen
        gameId="2031_w3_1_2"
        league={league}
        actions={{ getBoxScore: vi.fn() }}
        onBack={vi.fn()}
        onNavigate={onNavigate}
      />,
    );

    const summary = getByTestId('game-book-view-summary');
    expect(summary.contains(getByTestId('game-book-decision-summary'))).toBe(true);
    expect(summary.contains(getByTestId('game-book-review-next-week'))).toBe(true);
    expect(queryAllByTestId('game-book-return')).toHaveLength(1);
    expect(queryAllByTestId('game-book-score-hero')).toHaveLength(1);
    expect(queryByText('Game Book Detail')).toBeNull();
    expect(document.querySelector('.app-screen-header')).toBeNull();

    fireEvent.click(getByTestId('game-book-review-next-week'));
    expect(onNavigate).toHaveBeenCalledTimes(1);
    expect(onNavigate).toHaveBeenCalledWith('Weekly Prep');
  });
});
