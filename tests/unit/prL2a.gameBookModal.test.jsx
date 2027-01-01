/** @vitest-environment jsdom */
/**
 * PR L2a-1 — the Game Book opens as a real modal, and the Award Races tab
 * button works. Played as Buffalo (team id 0).
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

vi.mock('../../src/ui/components/GameDetailScreen.jsx', () => ({
  default: ({ gameId, onBack, onNavigate, onPlayerSelect, backLabel }) => (
    <div data-testid="game-book" data-game-id={gameId}>
      <button type="button" data-testid="game-book-return" onClick={onBack}>{backLabel}</button>
      <section data-testid="game-book-decision-summary" />
      <button type="button" onClick={() => onNavigate('Weekly Prep')}>Review Next Week</button>
      <button type="button" onClick={() => onPlayerSelect(91, { source: 'game-book', player: { id: 91, name: 'Edge Rusher', pos: 'EDGE' } })}>Edge Rusher</button>
    </div>
  ),
}));
vi.mock('../../src/ui/components/Leaders.jsx', () => ({ default: () => <h2>Leaders screen</h2> }));
vi.mock('../../src/ui/components/LeagueLeaders.jsx', () => ({ default: () => <h2>League Leaders screen</h2> }));
vi.mock('../../src/ui/components/AwardRaces.jsx', () => ({ default: () => <h2>Award Races screen</h2> }));
vi.mock('../../src/ui/components/WeeklyPrepScreen.jsx', () => ({ default: () => <h2>Weekly Prep screen</h2> }));
import LeagueDashboard from '../../src/ui/components/LeagueDashboard.jsx';
import { isModalLayerActive, resetModalLayers } from '../../src/ui/utils/modalLayers.js';

const bills = { id: 0, name: 'Buffalo Bills', abbr: 'BUF', conf: 0, div: 0, roster: [], capRoom: 30, wins: 1, losses: 0, ties: 0, ptsFor: 24, ptsAgainst: 17, ovr: 80 };
const league = {
  year: 2026, seasonId: 's1', week: 2, phase: 'regular', userTeamId: 0,
  teams: [bills, { ...bills, id: 1, name: 'Miami Dolphins', abbr: 'MIA' }], schedule: { weeks: [] }, incomingTradeOffers: [],
};
const empty = async () => ({ payload: {} });
const actions = {
  getRoster: vi.fn(async () => ({ payload: { team: bills, players: [] } })),
  getAllSeasons: vi.fn(async () => ({ payload: { seasons: [] } })),
  getRecords: vi.fn(empty), getTransactions: vi.fn(empty), getPlayerCareer: vi.fn(async () => null), getPlayerDraftContext: vi.fn(empty),
};

function open(props = {}) {
  const onGameDetailBack = vi.fn();
  render(<LeagueDashboard league={league} actions={actions} busy={false} simulating={false} onAdvanceWeek={vi.fn()} onGameDetailBack={onGameDetailBack} onConsumeExternalBoxScore={vi.fn()} {...props} />);
  return { onGameDetailBack };
}
const openGameBook = () => open({ externalBoxScoreId: 's1_w1_1_0' });
const modal = () => screen.queryByRole('dialog', { name: 'Game Book' });

beforeEach(() => {
  resetModalLayers();
  window.matchMedia = vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  global.IntersectionObserver = vi.fn(function () { return { observe: vi.fn(), unobserve: vi.fn(), disconnect: vi.fn() }; });
});
afterEach(() => { cleanup(); resetModalLayers(); });

describe('Game Book modal', () => {
  it('registers as the top modal layer, holds focus and keeps its test ids', () => {
    openGameBook();
    expect(modal().style.zIndex).toBe('1150');
    expect(modal().contains(document.activeElement)).toBe(true);
    expect(isModalLayerActive()).toBe(true);
    expect(screen.getByTestId('game-book-decision-summary')).toBeTruthy();
  });

  it.each([
    ['the return button', () => screen.getByTestId('game-book-return')],
    ['the backdrop', () => screen.getByRole('button', { name: 'Close Game Book' })],
  ])('closes once from %s and releases the layer', (_label, control) => {
    const { onGameDetailBack } = openGameBook();
    fireEvent.click(control());
    expect(modal()).toBeNull();
    expect(onGameDetailBack).toHaveBeenCalledTimes(1);
    expect(isModalLayerActive()).toBe(false);
  });

  it('closes when a link inside it changes tab, so the new tab is not hidden', () => {
    const { onGameDetailBack } = openGameBook();
    fireEvent.click(screen.getByRole('button', { name: 'Review Next Week' }));
    expect(modal()).toBeNull();
    expect(screen.getByText('Weekly Prep screen')).toBeTruthy();
    expect(onGameDetailBack).toHaveBeenCalledTimes(1);
  });

  it('lets a player quick view opened from it keep focus, then takes focus back', () => {
    openGameBook();
    fireEvent.click(screen.getByRole('button', { name: 'Edge Rusher' }));
    const close = screen.getByRole('button', { name: 'Close player quick view' });
    expect(document.activeElement).toBe(close);
    expect(modal().style.zIndex).toBe('1150');
    fireEvent.click(close);
    expect(modal().contains(document.activeElement)).toBe(true);
    expect(isModalLayerActive()).toBe(true);
  });
});

describe('League section tabs', () => {
  it('the Award Races button switches from Leaders to Award Races', () => {
    open();
    fireEvent.click(screen.getByTestId('nav-league'));
    fireEvent.click(screen.getByTestId('section-tab-leaders'));
    expect(screen.getByText('Leaders screen')).toBeTruthy();
    fireEvent.click(screen.getByTestId('section-tab-award-races'));
    expect(screen.getByText('Award Races screen')).toBeTruthy();
    expect(screen.queryByText('Leaders screen')).toBeNull();
  });
});
