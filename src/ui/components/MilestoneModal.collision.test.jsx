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

  it('keeps the bracket (and focus in it) between the phase change and the champion, then hands over to Season Complete', () => {
    const behind = document.createElement('button');
    behind.textContent = 'Sim';
    behind.setAttribute('data-focus-target', 'sim-menu');
    document.body.appendChild(behind);
    const focusedBehind = [];
    const onFocusIn = (e) => { if (!e.target.closest('[aria-modal="true"]')) focusedBehind.push(e.target); };
    document.addEventListener('focusin', onFocusIn);
    try {
      const { rerender } = render(<MilestoneModal league={league()} />);
      expect(document.activeElement).toBe(bracketButton());
      // The worker reports offseason_resign first, the champion ~0.7s later.
      rerender(<MilestoneModal league={league({ phase: 'offseason_resign', championTeamId: null })} />);
      expect(bracketButton(), 'bracket waits for Season Complete').not.toBeNull();
      expect(document.activeElement).toBe(bracketButton());
      rerender(<MilestoneModal league={league({ phase: 'offseason_resign', championTeamId: 1 })} />);
      expect(seasonComplete()).not.toBeNull();
      expect(bracketButton()).toBeNull();
      expect(document.activeElement).toBe(screen.getByRole('button', { name: /Proceed to Offseason/ }));
      expect(focusedBehind, 'nothing behind the modals took focus').toEqual([]);
    } finally {
      document.removeEventListener('focusin', onFocusIn);
      behind.remove();
    }
  });

  it('closes the bracket at the phase change when Season Complete was already dismissed for the season', () => {
    localStorage.setItem(seasonCompleteDismissalKey('lg_bracket', 2026), '1');
    const { rerender } = render(<MilestoneModal league={league()} />);
    rerender(<MilestoneModal league={league({ phase: 'offseason_resign', championTeamId: null })} />);
    expect(bracketButton()).toBeNull();
  });

  it('has an opaque backdrop and dialog, a scrolling body and a pinned footer with a focused Proceed', () => {
    render(<MilestoneModal league={league({ phase: 'offseason_resign', championTeamId: 1 })} />);
    const dialog = seasonComplete();
    const backdrop = screen.getByTestId('season-complete-backdrop');
    // Opaque at both levels: nothing underneath shows through.
    expect(backdrop.style.backgroundColor).toBe('rgb(6, 8, 13)');
    // Rendered into <body>: no app ancestor (e.g. one left with a transform)
    // can become its containing block or stacking context.
    expect(backdrop.parentElement).toBe(document.body);
    expect(backdrop.style.position).toBe('fixed');
    expect(backdrop.contains(dialog)).toBe(true);
    expect(dialog.style.backgroundColor).toBe('rgb(11, 16, 24)');
    // Bounded flex column: the body scrolls, the footer is outside it.
    expect(dialog.style.display).toBe('flex');
    expect(dialog.style.flexDirection).toBe('column');
    expect(dialog.style.overflow).toBe('hidden');
    const body = screen.getByTestId('season-complete-body');
    const footer = screen.getByTestId('season-complete-actions');
    expect(body.style.overflowY).toBe('auto');
    expect(['0', '0px']).toContain(body.style.minHeight);
    expect(body.style.flex).toMatch(/^1 1 auto$/);
    expect(footer.style.flexShrink).toBe('0');
    expect(footer.parentElement).toBe(dialog);
    expect(body.contains(footer)).toBe(false);
    expect(body.nextElementSibling).toBe(footer);
    const proceed = screen.getByRole('button', { name: 'Proceed to Offseason' });
    expect(footer.contains(proceed)).toBe(true);
    expect(document.activeElement).toBe(proceed);
    // The championship content stays inside the scrolling body.
    expect(body.textContent).toContain('Super Bowl Champions');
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
