/** @vitest-environment jsdom */
/**
 * PR D — every UI surface that opens extension talks (or a restructure tip)
 * follows the ROOKIE_LOCKOUT rule the worker enforces:
 *  - ContractCenter "Open extension talks" is disabled with the lockout text;
 *  - the Roster mobile action sheet "Extend Contract" is disabled;
 *  - TeamHub trade-request "Offer Extension" is disabled;
 *  - ContractNegotiation passes the league phase, so an unlocked rookie gets
 *    the restructure tip (no phase made every rookie fail closed).
 * Veterans and unlocked rookies keep the enabled actions.
 */
import React from 'react';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import ContractCenter from '../ContractCenter.jsx';
import Roster from '../Roster.jsx';
import TeamHub from '../TeamHub.jsx';
import ContractNegotiation from '../ContractNegotiation.jsx';
import { generateSlottedRookieContract } from '../../../core/contracts/rookieWageScale.js';
import { buildUdfaContract, getRookieLockoutDetail } from '../../../core/contracts/rookieContractRules.js';
import { getPlayerRookieLockout } from '../../utils/rookieLockoutView.js';

afterEach(cleanup);
beforeEach(() => {
  // facesjs (FaceAvatar) touches IntersectionObserver, which jsdom lacks.
  global.IntersectionObserver = vi.fn(function () {
    return { observe: vi.fn(), unobserve: vi.fn(), disconnect: vi.fn() };
  });
});

const draftedAt = (index) => {
  const c = generateSlottedRookieContract(5, 2026);
  return { ...c, years: 4 - index, yearsRemaining: 4 - index, baseAnnual: c.nonProratedSalaryByYear[index] };
};
const udfaAt = (index) => {
  const c = buildUdfaContract({ startLeagueYear: 2026 });
  return { ...c, years: 3 - index, yearsRemaining: 3 - index, baseAnnual: c.nonProratedSalaryByYear[index] };
};
const vetContract = (years, baseAnnual = 6) => ({ baseAnnual, signingBonus: 0, years, yearsRemaining: years, yearsTotal: Math.max(3, years) });
const player = (id, name, contract, extra = {}) => ({
  id, name, pos: 'WR', ovr: 84, potential: 90, age: 23, morale: 70, schemeFit: 70, teamId: 1, status: 'active', contract, ...extra,
});

describe('getPlayerRookieLockout (UI helper)', () => {
  it('uses the worker-attached raw-contract detail only when computed for the phase being rendered', () => {
    const invalid = { reason: 'invalid_year_index:years_out_of_range', locked: true, code: 'ROOKIE_LOCKOUT', rookieContractType: 'drafted', viewPhase: 'regular' };
    // Normalized view contract (years clamped to 1) with the raw-contract detail attached.
    const p = player('x', 'Clamped', { ...draftedAt(3), years: 1, yearsRemaining: 1, rookieLockout: invalid });
    expect(getRookieLockoutDetail(p, { phase: 'regular' }).locked).toBe(false);
    expect(getPlayerRookieLockout(p, 'regular')).toMatchObject({ locked: true, detail: invalid });
    // Stale attachment (different phase) is ignored and recomputed locally.
    expect(getPlayerRookieLockout(p, 'offseason_resign').locked).toBe(false);
    expect(getPlayerRookieLockout(player('v', 'Vet', vetContract(1)), 'regular')).toMatchObject({ locked: false, message: null });
  });
});

describe('ContractCenter: Open extension talks', () => {
  const league = (phase, roster) => ({
    phase, year: 2026, week: 6, userTeamId: 1,
    teams: [{ id: 1, name: 'Club', abbr: 'CLB', wins: 3, losses: 2, ties: 0, capTotal: 301.2, capUsed: 200, capRoom: 101.2, deadCap: 0, roster }],
  });

  it('is disabled with the lockout text for a locked rookie and enabled for a veteran', () => {
    const roster = [
      player('rk', 'Locked Rookie', draftedAt(1), { ovr: 88 }),
      player('vt', 'Expiring Vet', vetContract(1, 9), { ovr: 88, age: 27 }),
    ];
    render(<ContractCenter league={league('regular', roster)} actions={{}} />);
    const rookieBtn = screen.getAllByTestId('contract-center-open-talks-rk')[0];
    expect(rookieBtn.disabled).toBe(true);
    expect(rookieBtn.getAttribute('title')).toMatch(/rookie contract/);
    expect(screen.getAllByTestId('contract-center-rookie-lockout-rk')[0].textContent).toMatch(/third regular season/);
    const vetBtn = screen.getAllByTestId('contract-center-open-talks-vt')[0];
    expect(vetBtn.disabled).toBe(false);
    expect(screen.queryByTestId('contract-center-rookie-lockout-vt')).toBeNull();
  });

  it('is enabled for a UDFA once his second regular season is over (playoffs)', () => {
    const roster = [player('ud', 'Unlocked UDFA', udfaAt(1), { ovr: 88 })];
    render(<ContractCenter league={league('playoffs', roster)} actions={{}} />);
    const btn = screen.getAllByTestId('contract-center-open-talks-ud')[0];
    expect(btn.disabled).toBe(false);
    expect(screen.queryByTestId('contract-center-rookie-lockout-ud')).toBeNull();
  });
});

describe('Roster mobile action sheet: Extend Contract', () => {
  const originalWidth = window.innerWidth;
  afterEach(() => { Object.defineProperty(window, 'innerWidth', { configurable: true, value: originalWidth }); });

  async function openSheet(rosterPlayers, phase) {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 500 });
    const league = {
      week: 3, year: 2026, phase, userTeamId: 1, salaryCap: 200_000_000,
      teams: [{ id: 1, name: 'Sharks', abbr: 'SHK', wins: 2, losses: 1, capRoom: 30, roster: rosterPlayers, picks: [], strategies: {} }],
    };
    const actions = {
      getRoster: vi.fn(async () => ({ payload: { team: { id: 1, name: 'Sharks', capRoom: 30, capTotal: 200 }, players: rosterPlayers } })),
    };
    render(<Roster league={league} actions={actions} onPlayerSelect={() => {}} initialState={{ view: 'table', filter: 'ALL' }} />);
    await waitFor(() => expect(actions.getRoster).toHaveBeenCalled());
    // The last match is the mobile list row (an earlier one is a summary label).
    const row = (await screen.findAllByText(rosterPlayers[0].name)).at(-1);
    fireEvent.pointerDown(row);
    await act(async () => { await new Promise((r) => setTimeout(r, 600)); });
    return screen.findByTestId('action-sheet-extend');
  }

  it('is disabled with the lockout reason for a locked rookie', async () => {
    const btn = await openSheet([player('r1', 'Locked Rookie', draftedAt(2))], 'regular');
    expect(btn.disabled).toBe(true);
    expect(btn.getAttribute('title')).toMatch(/rookie contract/);
    expect(screen.getByTestId('action-sheet-extend-reason').textContent).toMatch(/third regular season/);
  });

  it("is enabled for the same rookie in the legacy 'offseason' re-signing window", async () => {
    const btn = await openSheet([player('r1', 'Locked Rookie', draftedAt(2))], 'offseason');
    expect(btn.disabled).toBe(false);
    expect(screen.queryByTestId('action-sheet-extend-reason')).toBeNull();
  });
});

describe('TeamHub trade request: Offer Extension', () => {
  const league = (phase, roster) => ({
    userTeamId: 1, year: 2026, week: 4, phase, schedule: [],
    teams: [{
      id: 1, name: 'Sharks', wins: 2, losses: 1, roster,
      tradeRequestAlerts: roster.map((p) => ({ playerId: p.id, playerName: p.name, pos: p.pos, ovr: p.ovr, reason: 'playing_time', stonewalledWeeks: 0 })),
    }],
  });

  it('is disabled for a locked rookie and enabled for a veteran', () => {
    const offer = vi.fn();
    const roster = [player(11, 'Locked Rookie', udfaAt(1)), player(12, 'Vet Receiver', vetContract(2))];
    render(<TeamHub league={league('regular', roster)} actions={{ offerExtensionToWithdraw: offer, honorTradeRequest: vi.fn(), stonewallTradeRequest: vi.fn() }} initialSection="Overview" />);
    const rookieBtn = screen.getByTestId('trade-request-offer-extension-11');
    expect(rookieBtn.disabled).toBe(true);
    expect(rookieBtn.getAttribute('title')).toMatch(/rookie contract/);
    expect(screen.getByTestId('trade-request-rookie-lockout-11').textContent).toMatch(/second regular season/);
    fireEvent.click(rookieBtn);
    expect(offer).not.toHaveBeenCalled();

    const vetBtn = screen.getByTestId('trade-request-offer-extension-12');
    expect(vetBtn.disabled).toBe(false);
    fireEvent.click(vetBtn);
    expect(offer).toHaveBeenCalledWith(12);
  });

  it('is enabled for the same rookie in the re-signing window', () => {
    const roster = [player(11, 'Locked Rookie', udfaAt(1))];
    render(<TeamHub league={league('offseason_resign', roster)} actions={{ offerExtensionToWithdraw: vi.fn() }} initialSection="Overview" />);
    expect(screen.getByTestId('trade-request-offer-extension-11').disabled).toBe(false);
    expect(screen.queryByTestId('trade-request-rookie-lockout-11')).toBeNull();
  });
});

describe('ContractNegotiation restructure tip', () => {
  const userTeam = { id: 1, capRoom: 40, deadCapItems: [] };
  const renderFor = (p, phase) => render(
    <ContractNegotiation player={p} capRoom={40} userTeam={userTeam} league={{ phase }} onNavigateToRoster={() => {}} onOffer={() => {}} onClose={() => {}} />,
  );

  it('shows the tip for an unlocked rookie (drafted Year 3 in the re-signing window)', () => {
    renderFor(player('a', 'Unlocked Rookie', draftedAt(2), { age: 25 }), 'offseason_resign');
    expect(screen.getByTestId('contract-negotiation-restructure-hint')).toBeTruthy();
  });

  it('hides the tip for the same rookie while still locked (regular season)', () => {
    renderFor(player('a', 'Unlocked Rookie', draftedAt(2), { age: 25 }), 'regular');
    expect(screen.queryByTestId('contract-negotiation-restructure-hint')).toBeNull();
  });
});
