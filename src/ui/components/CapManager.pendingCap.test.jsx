/** @vitest-environment jsdom */
import React from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import CapManager from './CapManager.jsx';

// Canonical worker cap fields (buildViewState → recalculateTeamCap):
//   capUsed = player cap hits + staff payroll + deadCap, capRoom = capTotal - capUsed.
// The QB's current-year cap hit is baseAnnual + signingBonus / yearsTotal
// (calculateContractCapHit) = 20 + 9 / 3 = 23.0 — NOT baseAnnual and NOT a
// legacy `contract.salary`.
const CAP_TOTAL = 301.2;
const DEAD_CAP = 2;
const STAFF_PAYROLL = 1.5;
const QB_CAP_HIT = 23;
const CAP_USED = QB_CAP_HIT + STAFF_PAYROLL + DEAD_CAP; // 26.5 (dead money already inside)
const CAP_ROOM = 274.7; // worker value: 301.2 - 26.5
const PENDING_RESERVED = 15; // two pending offers: $12.5M + $2.5M
const EXPECTED_EFFECTIVE = CAP_ROOM - PENDING_RESERVED;

const canonicalTeam = (overrides = {}) => ({
  id: 0,
  capTotal: CAP_TOTAL,
  capUsed: CAP_USED,
  capRoom: CAP_ROOM,
  deadCap: DEAD_CAP,
  roster: [
    {
      id: 1,
      name: 'Cap QB',
      pos: 'QB',
      ovr: 80,
      age: 27,
      contract: { baseAnnual: 20, signingBonus: 9, yearsTotal: 3, years: 2, yearsRemaining: 2, guaranteedPct: 0.5 },
    },
  ],
  ...overrides,
});

const baseLeague = (pendingOffers = [], team = canonicalTeam()) => ({
  userTeamId: 0,
  teams: [team],
  pendingOffers,
});

describe('CapManager baseline cap snapshot', () => {
  afterEach(cleanup);

  it('renders the canonical worker cap fields verbatim (no roster re-sum, no $200M ceiling)', () => {
    render(<CapManager league={baseLeague()} actions={{}} />);
    expect(screen.getByTestId('cap-manager-room').textContent).toBe(`$${CAP_ROOM.toFixed(1)}M`);
    expect(screen.getByTestId('cap-manager-total').textContent).toBe(`$${CAP_TOTAL.toFixed(1)}M`);
    expect(screen.getByTestId('cap-manager-used').textContent).toBe(`$${CAP_USED.toFixed(1)}M`);
    expect(screen.getByTestId('cap-manager-dead').textContent).toBe(`$${DEAD_CAP.toFixed(1)}M`);
    const text = document.body.textContent;
    expect(text).not.toContain('$200M');
    expect(text).not.toContain('$255');
  });

  it('shows each player\'s current-year cap hit and remaining years from the contract', () => {
    render(<CapManager league={baseLeague()} actions={{}} />);
    const row = screen.getByText('Cap QB').closest('tr');
    expect(within(row).getByTestId('cap-manager-cap-hit').textContent).toBe(QB_CAP_HIT.toFixed(1));
    expect(within(row).getByTestId('cap-manager-years').textContent).toBe('2');
  });

  it('renders "—" (not $0 or a fabricated ceiling) when canonical cap fields are missing', () => {
    const team = canonicalTeam({ capTotal: undefined, capUsed: undefined, capRoom: undefined, deadCap: undefined });
    render(<CapManager league={baseLeague([], team)} actions={{}} />);
    expect(screen.getByTestId('cap-manager-room').textContent).toBe('—');
    expect(screen.getByTestId('cap-manager-total').textContent).toBe('—');
    expect(screen.getByTestId('cap-manager-used').textContent).toBe('—');
    expect(screen.getByTestId('cap-manager-dead').textContent).toBe('—');
    const text = document.body.textContent;
    expect(text).not.toContain('$200M');
    expect(text).not.toContain('$255');
  });

  it('shows "—" for a player cap hit when the contract is missing (no $2M legacy default)', () => {
    const team = canonicalTeam({ roster: [{ id: 9, name: 'No Deal', pos: 'WR', ovr: 60, age: 23 }] });
    render(<CapManager league={baseLeague([], team)} actions={{}} />);
    const row = screen.getByText('No Deal').closest('tr');
    expect(within(row).getByTestId('cap-manager-cap-hit').textContent).toBe('—');
    expect(within(row).getByTestId('cap-manager-years').textContent).toBe('—');
  });
});

describe('CapManager pending-offer cap display', () => {
  afterEach(cleanup);

  it('shows reserved pending cap and effective cap space, counting only pending rows', () => {
    const { container } = render(
      <CapManager
        league={baseLeague([
          { id: 'o1', status: 'pending', annualCapHit: 12.5 },
          { id: 'o2', status: 'pending', annualCapHit: 2.5 },
          // Resolved rows must not reserve cap.
          { id: 'o3', status: 'accepted', annualCapHit: 40 },
          { id: 'o4', status: 'withdrawn', annualCapHit: 40 },
        ])}
        actions={{}}
      />,
    );
    expect(container.textContent).toContain(`Pending FA offers reserve $${PENDING_RESERVED.toFixed(1)}M`);
    expect(container.textContent).toContain(`Effective cap space: $${EXPECTED_EFFECTIVE.toFixed(1)}M`);
    // The projection is separate: the baseline snapshot is unchanged.
    expect(screen.getByTestId('cap-manager-room').textContent).toBe(`$${CAP_ROOM.toFixed(1)}M`);
  });

  it('hides the reserved line when no offers are pending', () => {
    const { container } = render(<CapManager league={baseLeague([])} actions={{}} />);
    expect(container.textContent).not.toContain('Pending FA offers reserve');
    expect(container.textContent).toContain('Dead Cap');
  });
});
