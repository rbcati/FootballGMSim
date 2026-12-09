/** @vitest-environment jsdom */
import React from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import CapManager from './CapManager.jsx';
import { generateSlottedRookieContract } from '../../core/contracts/rookieWageScale.js';

// PR 4: a locked rookie's Restructure / Extend buttons are disabled with the
// lockout reason (the worker would refuse them), its cap hit shows to 3
// decimals, and a veteran's row is unchanged.
const league = (phase) => ({
  userTeamId: 0,
  phase,
  pendingOffers: [],
  teams: [{
    id: 0, capTotal: 301.2, capUsed: 30, capRoom: 271.2, deadCap: 0,
    roster: [
      { id: 'r1', name: 'Rookie QB', pos: 'QB', ovr: 70, age: 22, contract: generateSlottedRookieContract(1, 2026) },
      { id: 'v1', name: 'Vet WR', pos: 'WR', ovr: 80, age: 29, contract: { baseAnnual: 10, signingBonus: 6, years: 3, yearsTotal: 3, yearsRemaining: 3 } },
    ],
  }],
});

describe('CapManager ROOKIE_LOCKOUT', () => {
  afterEach(cleanup);

  it('disables Restructure and Extend for a locked rookie only', () => {
    render(<CapManager league={league('regular')} actions={{}} />);
    const rookieRow = screen.getByText('Rookie QB').closest('tr');
    const vetRow = screen.getByText('Vet WR').closest('tr');
    expect(within(rookieRow).getByTestId('cap-manager-cap-hit').textContent).toBe('10.413');
    expect(within(vetRow).getByTestId('cap-manager-cap-hit').textContent).toBe('12.0');
    for (const name of ['Restructure', 'Extend']) {
      const btn = within(rookieRow).getByRole('button', { name });
      expect(btn.disabled).toBe(true);
      expect(btn.getAttribute('title')).toMatch(/rookie contract/);
      expect(within(vetRow).getByRole('button', { name }).disabled).toBe(false);
    }
  });
});
