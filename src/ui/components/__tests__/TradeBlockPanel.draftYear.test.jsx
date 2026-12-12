/** @vitest-environment jsdom */
/**
 * PR C — the League Block shows a pick asset's draft year (stored season + 1).
 * generateAITradeBlock only lists picks for contender teams, so it is mocked
 * here to return a pick asset deterministically; the label is the panel's.
 */
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

vi.mock('../../../core/trades/tradeBlockGenerator.js', () => ({
  generateAITradeBlock: vi.fn((team) => (Number(team?.id) === 1
    ? [{ assetType: 'pick', pickId: 'o-2027-r5', pick: { id: 'o-2027-r5', season: 2027, round: 5, originalOwner: 1, currentOwner: 1 }, teamId: 1, reason: 'surplus pick', reasonKey: 'surplus_pick', reasonTags: ['surplus_pick'], score: 48, value: 10 }]
    : [])),
}));

import TradeBlockPanel from '../TradeBlockPanel.jsx';

afterEach(() => cleanup());

describe('TradeBlockPanel League Block', () => {
  it('labels a pick asset with its draft year', () => {
    const league = {
      year: 2026, season: 2026, week: 3, phase: 'regular', userTeamId: 0,
      teams: [
        { id: 0, name: 'Users', abbr: 'USR', roster: [], picks: [] },
        { id: 1, name: 'Others', abbr: 'OPP', roster: [], picks: [] },
      ],
    };
    const { container } = render(<TradeBlockPanel roster={[]} league={league} />);
    fireEvent.click(screen.getByTestId('league-block-toggle'));
    expect(container.textContent).toContain('2028 Round 5');
    expect(container.textContent).not.toContain('2027 Round 5');
  });
});
