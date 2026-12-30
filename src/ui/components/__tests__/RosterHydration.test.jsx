/** @vitest-environment jsdom */
/**
 * PR L1b-1 — ROSTER_DATA has no depth or injury fields. The Roster screen fills
 * them in from the view-state roster and derives the scheme bonus from the fit.
 */
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { DEPTH_CHART_ROWS } from '../../../core/depthChart.js';
import Roster, { countUnsetDepth, hydrateRosterPlayers } from '../Roster.jsx';

const slim = (id, pos, over = {}) => ({ id, name: `${pos} ${id}`, pos, age: 26, ovr: 75, potential: 76, teamId: 1, status: 'active', morale: 75, schemeFit: 60, contract: { baseAnnual: 2, years: 3, yearsRemaining: 3 }, ...over });
const lead = (id, pos, rowKey, over = {}) => ({ id, pos, depthOrder: 1, depthChart: { rowKey, order: 1 }, injuryWeeksRemaining: 0, ...over });

// One leader per depth row, one injured backup and one reserve with no slot.
const LEADS = DEPTH_CHART_ROWS.map((row, i) => ({ id: i + 1, pos: row.match[0], rowKey: row.key }));
const viewRoster = [
  ...LEADS.map((p) => lead(p.id, p.pos, p.rowKey)),
  { id: 50, pos: 'QB', depthOrder: 2, depthChart: { rowKey: 'QB', order: 2 }, injury: { name: 'Knee', weeksRemaining: 3 }, injuryWeeksRemaining: 3 },
  { id: 51, pos: 'WR', depthOrder: 0, depthChart: null, injuryWeeksRemaining: 0 },
];
const players = [
  ...LEADS.map((p) => slim(p.id, p.pos)),
  slim(50, 'QB', { schemeFit: 86 }),
  slim(51, 'WR', { schemeFit: 45 }),
];
const leagueWith = (roster) => ({ userTeamId: 1, year: 2026, week: 3, phase: 'regular', teams: [{ id: 1, strategies: {}, roster }] });
const actions = () => ({ getRoster: vi.fn(async () => ({ payload: { team: { id: 1, name: 'Sharks' }, players } })) });

afterEach(cleanup);

describe('hydrateRosterPlayers', () => {
  it('adds depth and injury by id, across number and string ids', () => {
    const [qb] = hydrateRosterPlayers([slim(50, 'QB')], [{ ...viewRoster.find((p) => p.id === 50), id: '50' }]);
    expect(qb).toMatchObject({ id: 50, name: 'QB 50', depthOrder: 2, depthChart: { rowKey: 'QB', order: 2 }, injuryWeeksRemaining: 3 });
  });

  it('keeps an optimistic local depth edit over the view state', () => {
    const local = slim(1, 'QB', { depthOrder: 2, depthChart: { rowKey: 'QB', order: 2 } });
    expect(hydrateRosterPlayers([local], viewRoster)[0]).toMatchObject({ depthOrder: 2, depthChart: { order: 2 } });
  });

  it('leaves rows alone when there is nothing to merge', () => {
    expect(hydrateRosterPlayers(players, undefined)).toBe(players);
    const stranger = slim(999, 'S');
    expect(hydrateRosterPlayers([stranger], viewRoster)[0]).toBe(stranger);
  });
});

describe('countUnsetDepth', () => {
  it('counts everyone when no chart exists, then only rows without a leader', () => {
    expect(countUnsetDepth(players)).toBe(players.length);
    expect(countUnsetDepth(viewRoster)).toBe(0); // the slotless reserve is not a problem
    expect(countUnsetDepth(viewRoster.filter((p) => p.depthChart?.rowKey !== 'K'))).toBe(1);
  });
});

describe('Roster screen', () => {
  it('shows depth leads, injuries and a ready depth chart instead of "0 starters · N unset"', async () => {
    render(<Roster league={leagueWith(viewRoster)} actions={actions()} onPlayerSelect={() => {}} />);
    await screen.findByText(`${LEADS.length} depth leads`);
    const text = document.getElementById('roster').textContent;
    expect(text).toContain('Depth chart ready');
    expect(text).toContain('1 injured');
    // The injured player is a backup, so every leader is still healthy.
    expect(text).toContain(`${LEADS.length}/${LEADS.length} depth leads healthy`);
    expect(text).not.toMatch(/\d+ starters\b|\d+ unset/);
    fireEvent.click(screen.getByRole('button', { name: `Starter tier: ${LEADS.length} depth leads` }));
    expect(await screen.findByText(`Showing ${LEADS.length} of ${players.length} players`, { exact: false })).toBeTruthy();
  });

  it('derives the scheme bonus from the fit score', async () => {
    const { container } = render(<Roster league={leagueWith(viewRoster)} actions={actions()} onPlayerSelect={() => {}} />);
    await screen.findByText('QB 50');
    const bonus = (name) => [...container.querySelectorAll('tbody tr')].find((row) => row.textContent.includes(name)).querySelector('[style*="min-width: 48px"]').textContent;
    expect(bonus('QB 50')).toContain('+4');
    expect(bonus('WR 51')).toContain('-1');
    expect(bonus('QB 1')).toContain('0');
  });
});
