/** @vitest-environment jsdom */
/**
 * PR J2a — the free-agent offer form shows the cap room the team will really
 * have once the player signs, with the projected rookie reserve as its own row.
 */
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, within } from '@testing-library/react';
import { SignInlineForm } from '../../src/ui/components/FreeAgency.jsx';
import CapImpactSummary from '../../src/ui/components/common/CapImpactSummary.jsx';
import { computeFaCapBreakdown, computeFaCapPreview } from '../../src/ui/utils/freeAgencyCapContext.js';
import { getActiveCapHit } from '../../src/core/contracts/contractObligations.js';

const TEAM = 0;
const RESERVE = 18.08;
const player = {
  id: 11, name: 'Ask Match', pos: 'QB', age: 27, ovr: 88, _ask: 26.1,
  contract: { baseAnnual: 3 }, demandProfile: { askAnnual: 26.1, askYears: 4, askBonus: 16.7 }, offers: {}, market: {},
};
const ledger = [
  { playerId: 12, teamId: TEAM, status: 'pending', annualCapHit: 5 },
  { playerId: 11, teamId: TEAM, status: 'pending', annualCapHit: 30 }, // replaced by this offer
  { playerId: 13, teamId: 7, status: 'pending', annualCapHit: 44 }, // another team's
];

afterEach(cleanup);

function renderForm({ capRoom = 100, pendingOffers = ledger, rookieReserve = RESERVE, onSubmit = () => {} } = {}) {
  const view = render(
    <SignInlineForm player={player} capRoom={capRoom} asDiv onCancel={() => {}} onSubmit={onSubmit}
      pendingCapContext={{ teamId: TEAM, currentCapRoom: capRoom, pendingOffers, rookieReserve }} />,
  );
  const summary = view.getByTestId('cap-impact-summary');
  const row = (key) => {
    const el = summary.querySelector(`[data-row="${key}"]`);
    return el && Number(within(el).getByText(/\$/).textContent.replace(/[$M+]/g, ''));
  };
  return { view, summary, row };
}

describe('offer form cap rows', () => {
  it('lists the rookie reserve on its own and adds up row by row', () => {
    const { view, row, summary } = renderForm();
    expect(row('current')).toBe(100);
    expect(row('incoming')).toBe(-30.3);
    expect(row('projected')).toBe(69.7);
    expect(row('hold-Other pending offers')).toBe(-5);
    expect(row('hold-Projected rookie reserve')).toBe(-18.1);
    expect(row('after-holds')).toBe(46.6);
    expect(summary.textContent).toContain('Cap room after signing');
    // Same bottom line as the "Cap after all pending" figure above the form.
    expect(view.getByTestId('fa-offer-cap-after-pending').textContent).toContain('$46.6M');
  });

  it('shows the cap room that remains once the contract is on the books', () => {
    for (const capRoom of [100, 100.04, 53.27, 31.96]) {
      const { row } = renderForm({ capRoom, pendingOffers: [] });
      const committed = capRoom - getActiveCapHit({ contract: { baseAnnual: 26.1, signingBonus: 16.7, years: 4, yearsTotal: 4 } });
      expect(row('projected')).toBe(Math.round(committed * 10) / 10);
      cleanup();
    }
  });

  it('does not call a deal over the cap just because it uses reserved money', () => {
    const { view, row, summary } = renderForm({ capRoom: 40, pendingOffers: [] });
    expect(row('projected')).toBe(9.7);
    expect(row('after-holds')).toBe(-8.4);
    expect(summary.getAttribute('data-over-cap')).toBe('false');
    expect(view.queryByRole('alert')).toBeNull();
  });

  it('keeps the signing rule on real cap room only', () => {
    // Fits real room, not the reserve: still allowed.
    const allowed = vi.fn();
    const first = renderForm({ capRoom: 30.3, onSubmit: allowed });
    fireEvent.click(first.view.getByText('Confirm Bid'));
    expect(allowed).toHaveBeenCalledTimes(1);
    cleanup();
    // Over real room: still refused, even with no reserve at all.
    const refused = vi.fn();
    const second = renderForm({ capRoom: 30.2, rookieReserve: 0, pendingOffers: [], onSubmit: refused });
    fireEvent.click(second.view.getByText('Confirm Bid'));
    expect(refused).not.toHaveBeenCalled();
    expect(second.view.container.textContent).toContain('Cannot afford');
  });
});

describe('computeFaCapBreakdown', () => {
  it('adds up at the displayed precision for awkward cents', () => {
    const tenths = (n) => Math.round(n * 10);
    for (let i = 0; i < 200; i += 1) {
      const args = {
        capRoom: 12.34 + i * 0.617, rookieReserve: 18.08, teamId: TEAM, playerId: 11,
        ledger: [{ playerId: 12, teamId: TEAM, annualCapHit: 1.37 * (i % 5) }],
        contract: { baseAnnual: 3.1 + i * 0.113, yearsTotal: 1 + (i % 7), signingBonus: i * 0.29 },
      };
      const b = computeFaCapBreakdown(args);
      expect(tenths(b.capRoom) - tenths(b.capHit)).toBe(tenths(b.roomAfterSigning));
      expect(tenths(b.roomAfterSigning) - tenths(b.otherPending) - tenths(b.rookieReserve)).toBe(tenths(b.roomAfterReserves));
      expect(computeFaCapPreview(args)).toBe(b.roomAfterReserves);
    }
  });

  it('has no preview without a known cap room', () => {
    expect(computeFaCapBreakdown({ capRoom: null })).toBeNull();
    expect(computeFaCapPreview({ capRoom: null })).toBeNull();
  });
});

it('CapImpactSummary shows no set-aside rows unless given some', () => {
  const view = render(<CapImpactSummary currentRoom={10} incoming={2} holds={[{ label: 'Reserve', amount: 0 }]} />);
  expect(view.container.querySelectorAll('[data-row]')).toHaveLength(4);
});
