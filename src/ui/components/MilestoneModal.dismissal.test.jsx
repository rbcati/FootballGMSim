/** @vitest-environment jsdom */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import MilestoneModal from './MilestoneModal.jsx';
import { resetMemoryDismissals, seasonCompleteDismissalKey } from '../utils/dismissalStore.js';

const teams = [
  { id: 1, abbr: 'BUF', name: 'Buffalo', wins: 13, losses: 4 },
  { id: 2, abbr: 'DAL', name: 'Dallas', wins: 12, losses: 5 },
];
const league = (overrides = {}) => ({
  activeLeagueId: 'lg_a',
  year: 2026,
  phase: 'offseason_resign',
  championTeamId: 1,
  userTeamId: 1,
  teams,
  ...overrides,
});
const proceed = () => screen.queryByRole('button', { name: 'Proceed to Offseason' });

describe('Season Complete dismissal scoping', () => {
  beforeEach(() => {
    localStorage.clear();
    resetMemoryDismissals();
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('does not record anything on open, only on Proceed', () => {
    render(<MilestoneModal league={league()} />);
    expect(proceed()).not.toBeNull();
    const key = seasonCompleteDismissalKey('lg_a', 2026);
    expect(localStorage.getItem(key)).toBeNull();
    fireEvent.click(proceed());
    expect(localStorage.getItem(key)).toBe('1');
  });

  it('stays dismissed after a reload (remount) when localStorage works', () => {
    const first = render(<MilestoneModal league={league()} />);
    fireEvent.click(proceed());
    first.unmount();
    resetMemoryDismissals();
    render(<MilestoneModal league={league()} />);
    expect(proceed()).toBeNull();
  });

  it('shows next season\'s splash even when the same team repeats as champion', () => {
    const { rerender } = render(<MilestoneModal league={league()} />);
    fireEvent.click(proceed());
    rerender(<MilestoneModal league={league({ phase: 'regular' })} />);
    rerender(<MilestoneModal league={league({ year: 2027, phase: 'offseason_resign' })} />);
    expect(proceed()).not.toBeNull();
  });

  it('shows another league\'s splash at the same season number', () => {
    const { rerender } = render(<MilestoneModal league={league()} />);
    fireEvent.click(proceed());
    rerender(<MilestoneModal league={league({ activeLeagueId: 'lg_b' })} />);
    expect(proceed()).not.toBeNull();
  });

  it('falls back to session-only memory when localStorage throws', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('denied'); });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('denied'); });
    const first = render(<MilestoneModal league={league()} />);
    fireEvent.click(proceed());
    first.unmount();
    render(<MilestoneModal league={league()} />);
    expect(proceed(), 'same session: still dismissed').toBeNull();
    cleanup();
    resetMemoryDismissals(); // reload: memory is gone
    render(<MilestoneModal league={league()} />);
    expect(proceed(), 'new session without storage: shown again').not.toBeNull();
  });

  it('never persists under an undefined league id', () => {
    render(<MilestoneModal league={league({ activeLeagueId: undefined })} />);
    fireEvent.click(proceed());
    expect(Object.keys(localStorage).filter((k) => k.includes('undefined'))).toEqual([]);
  });
});
