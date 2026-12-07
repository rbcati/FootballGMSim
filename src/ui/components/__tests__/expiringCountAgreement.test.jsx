/** @vitest-environment jsdom */
/**
 * The Franchise Summary and the Contract Center show one EXPIRING number: the
 * engine-backed count (contractExpiryView.deriveExpiringContracts). Before,
 * the Franchise Summary counted active players only and the Contract Center
 * read an empty board, so a real franchise showed e.g. 9 vs 0.
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import FranchiseSummaryPanel from '../FranchiseSummaryPanel.jsx';
import ContractCenter from '../ContractCenter.jsx';

afterEach(cleanup);

// facesjs (rendered via FaceAvatar on board rows) touches IntersectionObserver,
// which jsdom does not implement (same stub as playerCardGridIdSafety.test.jsx).
beforeEach(() => {
  global.IntersectionObserver = vi.fn(function () {
    return { observe: vi.fn(), unobserve: vi.fn(), disconnect: vi.fn() };
  });
});

const USER = 4;
const c = (years) => ({ baseAnnual: 5, signingBonus: 0, yearsTotal: Math.max(years, 1), years, yearsRemaining: years });

function league(rosterOverride) {
  const roster = rosterOverride !== undefined ? rosterOverride : [
    { id: 'a', name: 'Expiring A', pos: 'QB', ovr: 80, contract: c(1) },
    { id: 'a', name: 'Expiring A', pos: 'QB', ovr: 80, contract: c(1) }, // duplicate
    { id: 'b', name: 'Expiring B', pos: 'WR', ovr: 72, status: 'active', contract: c(1) },
    { id: 'ir', name: 'IR Player', pos: 'RB', ovr: 70, status: 'injured_reserve', contract: c(1) },
    { id: 'ps', name: 'PS Player', pos: 'CB', ovr: 58, status: 'practice_squad', contract: c(1) },
    { id: 'tag', name: 'Tagged', pos: 'TE', ovr: 79, contract: c(1), extensionDecision: 'tagged' },
    { id: 'none', name: 'No Contract', pos: 'LB', ovr: 60 },
    { id: 'long', name: 'Long Deal', pos: 'LT', ovr: 81, contract: c(4) },
  ];
  const team = { id: USER, name: 'User Club', abbr: 'USR', conf: 0, wins: 3, losses: 2, ties: 0, capTotal: 301.2, capUsed: 260, capRoom: 41.2, deadCap: 2, picks: [] };
  if (roster !== null) team.roster = roster;
  return {
    phase: 'regular', year: 2025, week: 6, userTeamId: USER,
    teams: [{ id: 1, name: 'Other', abbr: 'OTH', capTotal: 301.2, capUsed: 250, capRoom: 51.2, deadCap: 0, roster: [], picks: [] }, team],
  };
}

function shown(lg) {
  render(<FranchiseSummaryPanel league={lg} />);
  const summary = screen.getByTestId('franchise-summary-expiring').textContent;
  cleanup();
  render(<ContractCenter league={lg} actions={{}} onNavigate={() => {}} />);
  const header = screen.getByTestId('contract-center-expiring').textContent.replace(/^Expiring\s*/, '');
  const strip = screen.getByTestId('team-cap-strip-expiring').textContent;
  cleanup();
  return { summary, header, strip };
}

describe('Franchise Summary and Contract Center agree on EXPIRING', () => {
  it('show the same engine-backed count', () => {
    // a (once), b, ir, ps — tagged, contract-less and multi-year players do not expire.
    expect(shown(league())).toEqual({ summary: '4', header: '4', strip: '4' });
  });

  it('stay in agreement as the roster changes', () => {
    const lg = league();
    lg.teams[1].roster = lg.teams[1].roster.map((pl) => (pl.id === 'b' ? { ...pl, extensionDecision: 'extended' } : pl));
    expect(shown(lg)).toEqual({ summary: '3', header: '3', strip: '3' });
  });
});

describe('EXPIRING: unhydrated vs hydrated zero', () => {
  it('shows "—" on both screens when the roster is not hydrated', () => {
    expect(shown(league(null))).toEqual({ summary: '—', header: '—', strip: '—' });
  });

  it('shows "0" on both screens for a hydrated empty roster', () => {
    expect(shown(league([]))).toEqual({ summary: '0', header: '0', strip: '0' });
  });

  it('shows "0" on both screens when no hydrated contract expires', () => {
    expect(shown(league([{ id: 'x', name: 'Long', pos: 'QB', ovr: 80, contract: c(3) }]))).toEqual({ summary: '0', header: '0', strip: '0' });
  });
});
