/** @vitest-environment jsdom */
/**
 * PR L1b-1 — ROSTER_DATA has no depth or injury fields. The Roster screen fills
 * them in from the view-state roster and derives the scheme bonus from the fit.
 */
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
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

describe('Auto-Build Depth Chart', () => {
  const FIT = 60;
  // Each QB is [id, ovr, saved order, overrides]. The QB row has three slots.
  const autoBuild = async (qbs) => {
    // Staff every other row, with spare WRs left over for returns.
    const others = [
      ...LEADS.filter((p) => p.pos !== 'QB'),
      ...[2, 3, 4, 5, 6, 7].map((order) => ({ id: 70 + order, pos: 'WR', rowKey: 'WR', order })),
    ];
    const slimQbs = qbs.map(([id, ovr, , over]) => slim(id, 'QB', { ovr, schemeFit: FIT, ...over }));
    const saved = qbs.map(([id, , order]) => ({ id, pos: 'QB', depthOrder: order, depthChart: { rowKey: 'QB', order }, injuryWeeksRemaining: 0 }));
    const updateDepthChart = vi.fn(() => new Promise(() => {})); // stay on the optimistic state
    const api = { getRoster: vi.fn(async () => ({ payload: { team: { id: 1, name: 'Sharks' }, players: [...slimQbs, ...others.map((p) => slim(p.id, p.pos))] } })), updateDepthChart };
    const { container } = render(<Roster league={leagueWith([...saved, ...others.map((p) => lead(p.id, p.pos, p.rowKey, { depthChart: { rowKey: p.rowKey, order: p.order ?? 1 } }))])} actions={api} onPlayerSelect={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Adjust depth chart' }));
    const button = await screen.findByRole('button', { name: 'Auto-Build Depth Chart' });
    const shown = () => [...container.querySelectorAll('td')].map((td) => td.textContent.match(/QB \d{2}/)?.[0]).filter(Boolean);
    const before = shown();
    fireEvent.click(button);
    await waitFor(() => expect(updateDepthChart).toHaveBeenCalledTimes(1));
    const updates = updateDepthChart.mock.calls[0][0].filter((u) => u.rowKey === 'QB');
    return { before, updates: Object.fromEntries(updates.map((u) => [u.playerId, u.newOrder])), after: shown() };
  };

  it('re-ranks by rating instead of keeping the saved order', async () => {
    const { before, updates, after } = await autoBuild([[60, 70, 1], [61, 88, 2]]);
    expect(before.slice(0, 2)).toEqual(['QB 60', 'QB 61']); // the screen still opens on the saved order
    expect(updates).toEqual({ 61: 1, 60: 2 });
    expect(after.slice(0, 2)).toEqual(['QB 61', 'QB 60']);
  });

  it('lets scheme fit decide between equal ratings', async () => {
    const { updates } = await autoBuild([[60, 80, 1, { schemeFit: 40 }], [61, 80, 2, { schemeFit: 95 }]]);
    expect(updates).toEqual({ 61: 1, 60: 2 });
  });

  it('gives a saved leader who misses the cut a new order, so the row has one leader', async () => {
    const { updates } = await autoBuild([[60, 60, 1], [61, 88, 2], [62, 84, 3], [63, 80, 4]]);
    expect(updates).toEqual({ 61: 1, 62: 2, 63: 3, 60: 4 });
  });
});
