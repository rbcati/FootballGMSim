/** @vitest-environment jsdom */
import React from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import FranchiseSummaryPanel from './FranchiseSummaryPanel.jsx';
import {
  deriveExpiringContractCount,
  deriveNextDraftPickCount,
} from '../utils/franchiseSummaryCounters.js';

// The draft for season Y runs inside league year Y (regular → playoffs →
// offseason_resign → free_agency → draft) and handleStartNewSeason only then
// rolls the year to Y+1, so the upcoming draft is always `league.year`.
const YEAR = 2026;
const USER = 0;

const contract = (years, extra = {}) => ({ baseAnnual: 5, signingBonus: 0, yearsTotal: Math.max(years, 1), years, yearsRemaining: years, ...extra });

const pick = (id, season, round, originalOwner, currentOwner, extra = {}) => ({
  id, season, round, originalOwner, currentOwner, isCompensatory: false, compensatoryForName: null, ...extra,
});

function userRoster() {
  return [
    { id: 'p1', name: 'Expiring Starter', pos: 'QB', teamId: USER, status: 'active', contract: contract(1) },
    // Exact duplicate record of p1 must count once.
    { id: 'p1', name: 'Expiring Starter', pos: 'QB', teamId: USER, status: 'active', contract: contract(1) },
    // No explicit status → active (ContractCenter's `(status ?? 'active') === 'active'`).
    { id: 'p2', name: 'Expiring Vet', pos: 'WR', teamId: USER, contract: contract(1) },
    // Remaining length only recorded on yearsRemaining (contractRemainingYears fallback).
    { id: 'p3', name: 'Legacy Expiring', pos: 'TE', teamId: USER, status: 'active', contract: { baseAnnual: 2, yearsRemaining: 1 } },
    // Multi-year deal → not expiring.
    { id: 'p4', name: 'Locked Up', pos: 'LT', teamId: USER, status: 'active', contract: contract(3) },
    // Inactive / non-active roster statuses are excluded, as in ContractCenter.
    { id: 'p5', name: 'On IR', pos: 'RB', teamId: USER, status: 'injured_reserve', contract: contract(1) },
    { id: 'p6', name: 'Practice Squad', pos: 'CB', teamId: USER, status: 'practice_squad', contract: contract(1) },
    // Stale record belonging to another franchise → not on this roster.
    { id: 'p7', name: 'Traded Away', pos: 'S', teamId: 1, status: 'active', contract: contract(1) },
  ];
}

function hydratedLeague({ userRosterOverride, userPicksOverride, team1PicksOverride } = {}) {
  const userPicks = userPicksOverride ?? [
    pick('u26-1', YEAR, 1, USER, USER),
    pick('u26-1', YEAR, 1, USER, USER), // duplicate pick id → counted once
    pick('t1-26-3', YEAR, 3, 1, USER), // traded-in
    pick('u26-3', YEAR, 3, USER, USER),
    pick('c26-3', YEAR, 3, USER, USER, { isCompensatory: true, compensatoryForName: 'Lost FA' }), // upcoming comp pick
    // Commissioner edit rewrote currentOwner in place (PR #1816 `unmoved_owner_reassignment`): owned by team 1.
    pick('u26-4', YEAR, 4, USER, 1),
    pick('u27-1', YEAR + 1, 1, USER, USER), // later draft year → excluded
  ];
  const team1Picks = team1PicksOverride ?? [
    pick('u26-2', YEAR, 2, USER, 1), // traded away by the user
    pick('t1-26-1', YEAR, 1, 1, 1),
    pick('t1-26-2', YEAR, 2, 1, 1),
    pick('t1-26-4', YEAR, 4, 1, 1),
  ];
  const team2Picks = [
    pick('t2-26-1', YEAR, 1, 2, 2),
    pick('t2-26-2', YEAR, 2, 2, 2),
    pick('t2-26-3', YEAR, 3, 2, 2),
    // Held by team 2 but reassigned to the user in place → owned by the user.
    pick('t2-26-4', YEAR, 4, 2, USER),
  ];
  return {
    year: YEAR,
    week: 5,
    phase: 'regular',
    userTeamId: USER,
    settings: { draftRounds: 4 },
    teams: [
      { id: USER, name: 'User Club', abbr: 'USR', conf: 0, wins: 3, losses: 1, ties: 0, capTotal: 301.2, capUsed: 250, capRoom: 51.2, deadCap: 4, roster: userRosterOverride ?? userRoster(), picks: userPicks },
      { id: 1, name: 'Team One', abbr: 'ONE', conf: 0, wins: 2, losses: 2, ties: 0, capTotal: 301.2, capUsed: 280, capRoom: 21.2, deadCap: 0, roster: [], picks: team1Picks },
      { id: 2, name: 'Team Two', abbr: 'TWO', conf: 1, wins: 1, losses: 3, ties: 0, capTotal: 301.2, capUsed: 200, capRoom: 101.2, deadCap: 0, roster: [], picks: team2Picks },
    ],
  };
}

const EXPECTED_EXPIRING = 3; // p1 (deduped), p2, p3
const EXPECTED_NEXT_PICKS = 5; // u26-1 (deduped), t1-26-3, u26-3, c26-3, t2-26-4

describe('EXPIRING counter', () => {
  afterEach(cleanup);

  it('counts unique active roster players whose contract expires after the current season', () => {
    const league = hydratedLeague();
    expect(deriveExpiringContractCount(league, league.teams[0])).toEqual({ isAvailable: true, count: EXPECTED_EXPIRING });
    render(<FranchiseSummaryPanel league={league} />);
    expect(screen.getByTestId('franchise-summary-expiring').textContent).toBe(String(EXPECTED_EXPIRING));
  });

  it('shows "0" when the roster is hydrated with no expiring contracts', () => {
    const league = hydratedLeague({ userRosterOverride: [
      { id: 'a', teamId: USER, status: 'active', contract: contract(4) },
      { id: 'b', teamId: USER, status: 'active', contract: contract(2) },
    ] });
    render(<FranchiseSummaryPanel league={league} />);
    expect(screen.getByTestId('franchise-summary-expiring').textContent).toBe('0');
  });

  it('shows "0" for a hydrated but legitimately empty roster', () => {
    const league = hydratedLeague({ userRosterOverride: [] });
    render(<FranchiseSummaryPanel league={league} />);
    expect(screen.getByTestId('franchise-summary-expiring').textContent).toBe('0');
  });

  it('shows "—" when the roster is not hydrated, ignoring stale summary fields', () => {
    const league = hydratedLeague();
    delete league.teams[0].roster;
    league.teams[0].expiringContracts = 9; // stale legacy fallback must not be shown
    league.teams[0].contractsExpiring = 9;
    expect(deriveExpiringContractCount(league, league.teams[0])).toEqual({ isAvailable: false, count: null });
    render(<FranchiseSummaryPanel league={league} />);
    expect(screen.getByTestId('franchise-summary-expiring').textContent).toBe('—');
  });
});

describe('NEXT DRAFT PICKS counter', () => {
  afterEach(cleanup);

  it('counts unique picks the user owns (currentOwner) for the upcoming draft year only', () => {
    const league = hydratedLeague();
    expect(deriveNextDraftPickCount(league, league.teams[0])).toEqual({ isAvailable: true, count: EXPECTED_NEXT_PICKS, season: YEAR });
    render(<FranchiseSummaryPanel league={league} />);
    expect(screen.getByTestId('franchise-summary-next-draft-picks').textContent).toBe(String(EXPECTED_NEXT_PICKS));
  });

  it('ignores the stale userTeam.draftPicks field', () => {
    const league = hydratedLeague();
    league.teams[0].draftPicks = Array.from({ length: 12 }, (_, i) => ({ id: `stale-${i}`, season: YEAR + 1 }));
    render(<FranchiseSummaryPanel league={league} />);
    expect(screen.getByTestId('franchise-summary-next-draft-picks').textContent).toBe(String(EXPECTED_NEXT_PICKS));
  });

  it('shows "0" when the inventory is hydrated and the user owns no upcoming picks', () => {
    const league = hydratedLeague({
      userPicksOverride: [pick('u27-1', YEAR + 1, 1, USER, USER)],
      team1PicksOverride: [
        pick('u26-1', YEAR, 1, USER, 1), pick('u26-2', YEAR, 2, USER, 1), pick('u26-3', YEAR, 3, USER, 1), pick('u26-4', YEAR, 4, USER, 1),
        pick('t1-26-1', YEAR, 1, 1, 1), pick('t1-26-2', YEAR, 2, 1, 1), pick('t1-26-3', YEAR, 3, 1, 1), pick('t1-26-4', YEAR, 4, 1, 1),
      ],
    });
    // Team two still holds the in-place reassigned t2-26-4: move it back to team 2.
    league.teams[2].picks = league.teams[2].picks.map((p) => (p.id === 't2-26-4' ? { ...p, currentOwner: 2 } : p));
    expect(deriveNextDraftPickCount(league, league.teams[0])).toEqual({ isAvailable: true, count: 0, season: YEAR });
    render(<FranchiseSummaryPanel league={league} />);
    expect(screen.getByTestId('franchise-summary-next-draft-picks').textContent).toBe('0');
  });

  it('counts the never-generated regular rounds each team will receive (PR #1816 inventory rule)', () => {
    // A dynasty year past the three generated seasons: no team holds any record
    // for it, so the draft creates one regular pick per round for each team.
    const league = hydratedLeague();
    league.year = YEAR + 5;
    expect(deriveNextDraftPickCount(league, league.teams[0])).toEqual({ isAvailable: true, count: 4, season: YEAR + 5 });
  });

  it('shows "—" when the pick inventory is not hydrated', () => {
    const league = hydratedLeague();
    delete league.teams[0].picks;
    expect(deriveNextDraftPickCount(league, league.teams[0])).toEqual({ isAvailable: false, count: null, season: null });
    render(<FranchiseSummaryPanel league={league} />);
    expect(screen.getByTestId('franchise-summary-next-draft-picks').textContent).toBe('—');
  });

  it('shows "—" when the league year is unknown', () => {
    const league = hydratedLeague();
    delete league.year;
    render(<FranchiseSummaryPanel league={league} />);
    expect(screen.getByTestId('franchise-summary-next-draft-picks').textContent).toBe('—');
  });
});

describe('FranchiseSummaryPanel cap tiles', () => {
  afterEach(cleanup);

  it('shows the canonical cap snapshot and "—" when unavailable', () => {
    const league = hydratedLeague();
    const { unmount } = render(<FranchiseSummaryPanel league={league} />);
    expect(screen.getByTestId('franchise-summary-cap-room').textContent).toBe('$51.2M');
    expect(screen.getByTestId('franchise-summary-payroll').textContent).toBe('$250.0M');
    expect(screen.getByTestId('franchise-summary-dead-money').textContent).toBe('$4.0M');
    unmount();

    const missing = hydratedLeague();
    for (const key of ['capTotal', 'capUsed', 'capRoom', 'deadCap']) delete missing.teams[0][key];
    render(<FranchiseSummaryPanel league={missing} />);
    expect(screen.getByTestId('franchise-summary-cap-room').textContent).toBe('—');
    expect(screen.getByTestId('franchise-summary-payroll').textContent).toBe('—');
    expect(screen.getByTestId('franchise-summary-dead-money').textContent).toBe('—');
  });
});
