/** @vitest-environment jsdom */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import PlayerProfile from '../PlayerProfile.jsx';
import ContractCenter from '../ContractCenter.jsx';
import { generateSlottedRookieContract } from '../../../core/contracts/rookieWageScale.js';
import { getRookieLockoutDetail } from '../../../core/contracts/rookieContractRules.js';
import { buildPlayerDecisionPresentation } from '../../../core/playerDecisionPresentation.js';

const FORBIDDEN = /Explore extension|Extension candidate|Extension priority|Extension shortlist|Review extension decision/;

afterEach(() => cleanup());
beforeEach(() => {
  global.IntersectionObserver = vi.fn(function () {
    return { observe: vi.fn(), unobserve: vi.fn(), disconnect: vi.fn() };
  });
});

const actions = {
  getPlayerCareer: vi.fn(async () => null),
  getAllSeasons: vi.fn(async () => ({ payload: { seasons: [] } })),
  getPlayerDraftContext: vi.fn(async () => ({ payload: { context: { known: false } } })),
  getRecords: vi.fn(async () => ({ payload: { recordBook: null } })),
  getTransactions: vi.fn(async () => ({ payload: { transactions: [] } })),
};

function rookie() {
  return {
    id: 'rk1',
    name: 'Locked Rookie',
    pos: 'WR',
    age: 22,
    ovr: 90,
    potential: 94,
    teamId: 1,
    status: 'active',
    depthChart: { rowKey: 'WR', order: 1, role: 'starter' },
    contract: generateSlottedRookieContract(1),
  };
}

function veteran() {
  return {
    id: 'vt1',
    name: 'Expiring Veteran',
    pos: 'QB',
    age: 28,
    ovr: 80,
    potential: 80,
    teamId: 1,
    status: 'active',
    morale: 68,
    schemeFit: 65,
    depthChart: { rowKey: 'QB', order: 1, role: 'starter' },
    contract: { years: 1, yearsRemaining: 1, yearsTotal: 3, baseAnnual: 10, signingBonus: 0 },
  };
}

describe('locked-rookie profile copy', () => {
  it('shows the lockout sentence for a slotted year-0 rookie and keeps extension copy for an expiring veteran', async () => {
    const locked = rookie();
    expect(getRookieLockoutDetail(locked, { phase: 'regular' })).toMatchObject({
      locked: true,
      reason: 'before_unlock_season',
      index: 0,
    });
    const team = { id: 1, name: 'Dallas', abbr: 'DAL', wins: 4, losses: 2, ties: 0, capRoom: 40, roster: [locked] };
    const league = { phase: 'regular', seasonId: '2026', week: 2, year: 2026, teams: [team] };
    const presentation = buildPlayerDecisionPresentation({ player: locked, team, league });
    expect(presentation.recommendation.action).toMatch(/third regular season/);
    expect(presentation.recommendation.action).not.toMatch(FORBIDDEN);
    expect(presentation.contract.label).not.toMatch(FORBIDDEN);

    render(<PlayerProfile playerId="rk1" onClose={vi.fn()} actions={actions} teams={[team]} league={league} />);
    await waitFor(() => expect(screen.getByTestId('player-profile').textContent).toMatch(/third regular season/));
    fireEvent.click(screen.getByRole('button', { name: 'Contract', exact: true }));
    await waitFor(() => expect(screen.getByTestId('player-profile-rookie-lockout').textContent).toMatch(/third regular season/));
    fireEvent.click(screen.getByRole('button', { name: 'Development', exact: true }));
    expect(screen.getByTestId('player-profile').textContent).not.toMatch(FORBIDDEN);
    expect(screen.queryByRole('button', { name: 'Review extension decision' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Negotiate Extension' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Extension shortlist' })).toBeNull();

    cleanup();
    const vet = veteran();
    const depth = [1, 2, 3].map((index) => ({ id: `qb-${index}`, pos: 'QB', status: 'active', teamId: 1, ovr: 70 }));
    const vetTeam = { ...team, wins: 3, losses: 7, capRoom: 25, roster: [vet, ...depth] };
    render(<PlayerProfile playerId="vt1" onClose={vi.fn()} actions={actions} teams={[vetTeam]} league={{ ...league, teams: [vetTeam] }} />);
    await waitFor(() => expect(screen.getByTestId('player-decision-recommendation').textContent).toContain('Explore extension'));
    fireEvent.click(screen.getByRole('button', { name: 'Contract', exact: true }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Extension shortlist' })).toBeTruthy());
  });

  it('does not show the Extension candidate chip for a locked rookie', () => {
    const locked = rookie();
    const league = {
      phase: 'regular',
      year: 2026,
      week: 6,
      userTeamId: 1,
      teams: [{
        id: 1, name: 'Club', abbr: 'CLB', wins: 3, losses: 2, ties: 0,
        capTotal: 301.2, capUsed: 200, capRoom: 101.2, deadCap: 0, roster: [locked],
      }],
    };
    render(<ContractCenter league={league} actions={{}} />);
    const row = screen.getAllByTestId('contract-center-row-rk1')[0];
    expect(row.textContent).toMatch(/third regular season/);
    expect(row.textContent).not.toMatch(FORBIDDEN);
    expect(screen.getAllByTestId('contract-center-open-talks-rk1')[0].disabled).toBe(true);
  });
});
