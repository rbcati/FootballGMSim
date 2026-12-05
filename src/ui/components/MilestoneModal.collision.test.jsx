/** @vitest-environment jsdom */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import MilestoneModal from './MilestoneModal.jsx';
import { resetMemoryDismissals, seasonCompleteDismissalKey } from '../utils/dismissalStore.js';

const teams = Array.from({ length: 8 }, (_, i) => ({ id: i + 1, abbr: `T${i + 1}`, name: `Team ${i + 1}`, wins: 12 - i, losses: 5 + i }));
const playoffSeeds = {
  AFC: [1, 2, 3, 4].map((teamId, i) => ({ teamId, seed: i + 1 })),
  NFC: [5, 6, 7, 8].map((teamId, i) => ({ teamId, seed: i + 1 })),
};
const league = (overrides = {}) => ({
  activeLeagueId: 'lg_bracket',
  year: 2026,
  userTeamId: 1,
  teams,
  playoffSeeds,
  phase: 'playoffs',
  championTeamId: null,
  ...overrides,
});
const bracketButton = () => screen.queryByRole('button', { name: "Let's Go!" });
const seasonComplete = () => screen.queryByRole('dialog', { name: 'Season Complete' });

describe('Season Complete vs Playoff Bracket', () => {
  beforeEach(() => {
    localStorage.clear();
    resetMemoryDismissals();
  });
  afterEach(cleanup);

  it('takes exclusive ownership when the season ends with the bracket still open', () => {
    const { rerender } = render(<MilestoneModal league={league()} />);
    expect(bracketButton(), 'bracket opens for the playoffs').not.toBeNull();
    expect(screen.queryByText('PLAYOFF BRACKET')).not.toBeNull();

    // Sim to Offseason finishes while the bracket is open.
    rerender(<MilestoneModal league={league({ phase: 'offseason_resign', championTeamId: 1 })} />);
    expect(seasonComplete()).not.toBeNull();
    expect(bracketButton(), 'bracket closed, not stacked underneath').toBeNull();
    expect(screen.queryByText('PLAYOFF BRACKET'), 'no bracket text bleeding through').toBeNull();
  });

  it('behaves the same when the bracket was closed first', () => {
    const { rerender } = render(<MilestoneModal league={league()} />);
    fireEvent.click(bracketButton());
    expect(bracketButton()).toBeNull();
    rerender(<MilestoneModal league={league({ phase: 'offseason_resign', championTeamId: 1 })} />);
    expect(seasonComplete()).not.toBeNull();
    expect(bracketButton()).toBeNull();
  });

  it('closes the bracket when the playoffs end even before a champion is known', () => {
    const { rerender } = render(<MilestoneModal league={league()} />);
    rerender(<MilestoneModal league={league({ phase: 'offseason', championTeamId: null })} />);
    expect(bracketButton()).toBeNull();
  });

  it('has an opaque surface and a focused, reachable Proceed button', () => {
    render(<MilestoneModal league={league({ phase: 'offseason_resign', championTeamId: 1 })} />);
    const dialog = seasonComplete();
    expect(dialog.style.backgroundColor).toBe('rgb(6, 8, 13)');
    const proceed = screen.getByRole('button', { name: 'Proceed to Offseason' });
    expect(document.activeElement).toBe(proceed);
    const footer = screen.getByTestId('season-complete-actions');
    expect(footer.style.position).toBe('sticky');
    expect(footer.contains(proceed)).toBe(true);
  });

  it('keeps the reload dismissal: Proceed persists the league + season key', () => {
    const { unmount } = render(<MilestoneModal league={league({ phase: 'offseason_resign', championTeamId: 1 })} />);
    fireEvent.click(screen.getByRole('button', { name: 'Proceed to Offseason' }));
    expect(localStorage.getItem(seasonCompleteDismissalKey('lg_bracket', 2026))).toBe('1');
    unmount();
    resetMemoryDismissals();
    render(<MilestoneModal league={league({ phase: 'offseason_resign', championTeamId: 1 })} />);
    expect(seasonComplete()).toBeNull();
    expect(bracketButton()).toBeNull();
  });
});
