/** @vitest-environment jsdom */
import React from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import Leaders from '../Leaders.jsx';

afterEach(() => cleanup());

describe('Stat Leaders team column', () => {
  it('renders BUF for teamId 0 and FA when the row has no team', async () => {
    const actions = {
      getLeagueLeaders: async () => ({
        payload: {
          year: 2026,
          categories: {
            passing: {
              passYards: [
                { playerId: 'buf-qb', name: 'Buffalo QB', pos: 'QB', teamId: 0, teamAbbr: 'BUF', value: 4281 },
                { playerId: 'fa-qb', name: 'Street QB', pos: 'QB', teamId: null, teamAbbr: 'FA', value: 100 },
                { playerId: 'missing', name: 'Unset QB', pos: 'QB', teamId: null, value: 50 },
              ],
            },
          },
        },
      }),
    };
    render(<Leaders actions={actions} userTeamId={1} league={{ year: 2026 }} />);
    await waitFor(() => expect(screen.getByText('Buffalo QB')).toBeTruthy());
    const table = document.querySelector('.leaders-table');
    expect(table.textContent).toContain('BUF');
    expect(table.textContent).toContain('FA');
    const rows = [...table.querySelectorAll('tbody tr')].map((row) => row.textContent);
    expect(rows[0]).toContain('BUF');
    expect(rows[0]).not.toContain('FA');
    expect(rows[1]).toContain('FA');
    expect(rows[2]).toContain('FA');
  });
});
