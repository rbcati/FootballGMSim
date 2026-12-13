/** @vitest-environment jsdom */
/**
 * PR G — the FA card's "$X after signing" and the offer form's "Cap after all
 * pending" are the same computeFaCapPreview figure (rookie reserve included,
 * the player's own pending bid replaced rather than double-counted), card
 * years are the worker's askYears, the offer form defaults to the worker's
 * ask, and a payload without demandProfile still renders a usable card.
 */
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor, within } from '@testing-library/react';
import FreeAgency, { SignInlineForm } from '../FreeAgency.jsx';

const USER = 1;
const team = { id: USER, abbr: 'CHI', capRoom: 100, roster: [] };
const league = {
  userTeamId: USER,
  week: 1,
  phase: 'free_agency',
  teams: [team],
  freeAgencyState: { day: 2, maxDays: 5, complete: false },
};

const ROOKIE = 9.3;
// Player 11 has an active user bid; player 12 has one too. Team 7's bids
// (same player, another player) must never affect the user's preview.
const ledger = [
  { id: 'a', playerId: 11, playerName: 'Ask Match', teamId: USER, status: 'pending', annualCapHit: 30, years: 4, totalValue: 120, feedback: [] },
  { id: 'b', playerId: 12, playerName: 'Other Bid', teamId: USER, status: 'pending', annualCapHit: 5, years: 2, totalValue: 10, feedback: [] },
  { id: 'c', playerId: 11, playerName: 'Ask Match', teamId: 7, status: 'pending', annualCapHit: 44, years: 4, totalValue: 176, feedback: [] },
];

const askPlayer = {
  id: 11, name: 'Ask Match', pos: 'QB', age: 27, ovr: 88, potential: 88, schemeFit: 70,
  contract: { baseAnnual: 3 },
  demandProfile: { askAnnual: 26.1, askYears: 4, askBonus: 16.7, headline: 'Money-focused' },
  offers: { count: 2, userOffered: true, userBidAnnual: 26, userBidAnnualCapHit: 30, userBidYears: 4 },
  market: {},
};
const otherPlayer = {
  id: 12, name: 'Other Bid', pos: 'WR', age: 25, ovr: 70, potential: 74, schemeFit: 60,
  contract: { baseAnnual: 2 },
  demandProfile: { askAnnual: 4.5, askYears: 2, askBonus: 1, headline: 'Balanced' },
  offers: { count: 1, userOffered: true, userBidAnnual: 4.5, userBidAnnualCapHit: 5, userBidYears: 2 },
  market: {},
};

function actionsFor(freeAgents) {
  return {
    getFreeAgents: vi.fn(async () => ({
      payload: {
        freeAgents,
        phase: 'free_agency',
        faDay: 2,
        faMaxDays: 5,
        pendingOffers: ledger,
        capSummary: { capRoom: 100, reservedPendingCap: 35, effectiveCapRoom: 65, userRookieCapReserve: ROOKIE },
        userRookieCapReserve: ROOKIE,
        aiOfferCountByPlayerId: {},
      },
    })),
    getRoster: vi.fn(async () => ({ payload: { players: [] } })),
    submitOffer: vi.fn(async () => ({})),
  };
}

const money = (text) => Number(String(text).match(/\$(-?\d+(?:\.\d+)?)M/)?.[1]);

describe('FreeAgency — PR G cap preview parity', () => {
  afterEach(cleanup);

  it('card "$X after signing" equals the offer form "Cap after all pending" at the ask (rookie reserve, no self double-count)', async () => {
    const view = render(<FreeAgency userTeamId={USER} league={league} actions={actionsFor([askPlayer, otherPlayer])} />);
    const card = await waitFor(() => view.getByTestId('fa-card-cap-after-11'));
    // 100 - 5 (player 12's hold; 11's own 30 and team 7's 44 excluded) - 9.3 - ask cap hit (26.1 + 16.7/4 = 30.3)
    expect(money(card.textContent)).toBe(55.4);
    expect(card.textContent).toContain('after signing at ask');

    // Card years are the worker's askYears (4), not the age heuristic (3).
    expect(view.container.textContent).toMatch(/\$26\.1M\s*\/ 4y/);

    // Player 12's card: 100 - 30 (11's hold) - 9.3 - (4.5 + 1/2 = 5) = 55.7
    expect(money(view.getByTestId('fa-card-cap-after-12').textContent)).toBe(55.7);

    // Open the offer form (table row) for the player with the active pending bid.
    const row = view.getAllByText('Ask Match').map((el) => el.closest('tr')).find(Boolean);
    fireEvent.click(within(row).getByText('Update Bid'));
    const capCells = await waitFor(() => view.getAllByTestId('fa-offer-cap-after-pending'));
    for (const cell of capCells) expect(money(cell.textContent)).toBe(money(card.textContent));

    // The form defaults to the worker's ask.
    const annual = view.container.querySelector('input[type="number"][step="0.1"][max="60"]');
    const years = view.container.querySelector('input[type="number"][max="7"]');
    const bonus = view.getAllByTestId('fa-offer-bonus-input')[0];
    expect(Number(annual.value)).toBe(26.1);
    expect(Number(years.value)).toBe(4);
    expect(Number(bonus.value)).toBe(16.7);
  });

  it('a missing demandProfile keeps the legacy fallback and still renders the card', async () => {
    const legacy = { ...otherPlayer, id: 21, name: 'Legacy FA', age: 30, demandProfile: undefined, offers: { count: 0 } };
    const view = render(<FreeAgency userTeamId={USER} league={league} actions={actionsFor([legacy])} />);
    await waitFor(() => expect(view.container.textContent).toContain('Legacy FA'));
    // Legacy ask (rating heuristic) with the legacy age term — not blank, not NaN.
    expect(view.container.textContent).toMatch(/\$\d+\.\dM\s*\/ 2y/);
    expect(view.container.textContent).not.toMatch(/NaN/);
  });
});

describe('SignInlineForm — PR G', () => {
  afterEach(cleanup);

  it('editing a player with an active pending bid replaces (not double-counts) that bid and deducts the rookie reserve', () => {
    const pendingCapContext = { teamId: USER, currentCapRoom: 100, pendingOffers: ledger, rookieReserve: ROOKIE };
    const view = render(
      <SignInlineForm player={{ ...askPlayer, _ask: 26.1 }} capRoom={100} pendingCapContext={pendingCapContext} asDiv onCancel={() => {}} onSubmit={() => {}} />,
    );
    expect(money(view.getByTestId('fa-offer-cap-after-pending').textContent)).toBe(55.4);
    // Edit the annual: only this offer's cap hit changes.
    fireEvent.change(view.container.querySelector('input[type="number"][max="60"]'), { target: { value: '28.7' } });
    // 100 - 5 - 9.3 - (28.7 + 16.7/4 = 32.9)
    expect(money(view.getByTestId('fa-offer-cap-after-pending').textContent)).toBe(52.8);
  });

  it('submits the ask terms, bonus included', () => {
    const onSubmit = vi.fn();
    const view = render(<SignInlineForm player={{ ...askPlayer, _ask: 26.1 }} capRoom={100} asDiv onCancel={() => {}} onSubmit={onSubmit} />);
    fireEvent.click(view.getByText('Confirm Bid'));
    expect(onSubmit).toHaveBeenCalledWith({ baseAnnual: 26.1, yearsTotal: 4, signingBonus: 16.7 });
  });
});
