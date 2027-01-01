/** @vitest-environment jsdom */
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import FranchiseHQ from '../../src/ui/components/FranchiseHQ.jsx';
import FranchiseSummaryPanel from '../../src/ui/components/FranchiseSummaryPanel.jsx';
import SaveExportImport from '../../src/ui/components/SaveExportImport.jsx';
import TeamHub from '../../src/ui/components/TeamHub.jsx';

const player = (id, pos, ovr, rowKey, order = 1) => ({ id, teamId: 0, name: `${pos} ${id}`, pos, ovr, contract: { baseAnnual: 1, years: 3, yearsRemaining: 3 }, depthChart: { rowKey, order } });
const roster = [
  player(1, 'QB', 90, 'QB'), player(2, 'RB', 76, 'RB'), player(3, 'WR', 80, 'WR'), player(4, 'TE', 77, 'TE'),
  ...Array.from({ length: 5 }, (_, i) => player(10 + i, 'OL', 74 + i, 'OL', i + 1)),
  player(20, 'EDGE', 72, 'EDGE'), player(21, 'DT', 69, 'IDL'), player(22, 'LB', 68, 'LB'), player(23, 'CB', 73, 'CB'), player(24, 'S', 70, 'S'),
];
// Stored ratings deliberately disagree with the lineup, as live saves do.
// gmPersona is preset because buildPowerRankings back-fills it on the Dashboard.
const league = () => ({
  year: 2026, seasonId: 's1', week: 1, phase: 'regular', userTeamId: 0,
  teams: [
    { id: 0, gmPersona: 'Trader', abbr: 'BUF', name: 'Buffalo', conf: 0, div: 0, wins: 0, losses: 0, ovr: 51, offOvr: 52, defOvr: 53, offenseRating: 54, defenseRating: 55, roster },
    { id: 1, gmPersona: 'Trader', abbr: 'MIA', name: 'Miami', conf: 0, div: 0, wins: 0, losses: 0, ovr: 75, roster: [] },
  ],
  schedule: { weeks: [{ week: 1, games: [{ home: 0, away: 1, played: false }] }] },
});
const actions = { getDashboardLeaders: vi.fn().mockResolvedValue({ team: {}, league: {} }) };

afterEach(cleanup);

describe('PR L2a-2 canonical TEAM / OFF / DEF', () => {
  it('is identical on the Dashboard, Team Hub and Franchise Summary, and leaves the league unchanged', () => {
    const state = league();
    const before = structuredClone(state);

    render(<FranchiseHQ league={state} actions={actions} />);
    const hq = screen.getByTestId('hq-team-strength');
    const dashboard = ['TEAM', 'OFF', 'DEF'].map((label) => within(hq).getByText(label).parentElement.querySelector('strong').textContent);
    cleanup();

    render(<TeamHub league={state} actions={{}} />);
    const lineup = screen.getByLabelText('Starting lineup strength');
    const hub = ['TEAM', 'OFF', 'DEF'].map((label) => within(lineup).getByText(label).parentElement.querySelector('strong').textContent);
    cleanup();

    render(<FranchiseSummaryPanel league={state} />);
    const [, team, off, def] = screen.getByTestId('franchise-summary-team-ovr').textContent.match(/^(\d+) \(O (\d+) \/ D (\d+)\)$/);

    expect(hub).toEqual(dashboard);
    expect([team, off, def]).toEqual(dashboard);
    expect(dashboard).not.toContain('51');
    expect(state).toEqual(before);
  });
});

describe('PR L2a-2 save screen phase', () => {
  it('formats the phase of the loaded league', () => {
    const { container } = render(<SaveExportImport league={{ ...league(), phase: 'DRAFT_COMBINE' }} actions={{}} />);
    expect(container.textContent).toContain('Week 1 · Draft Combine');
    expect(container.textContent).not.toContain('DRAFT_COMBINE');
  });
});
