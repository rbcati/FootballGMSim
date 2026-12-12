/** @vitest-environment jsdom */
/**
 * PR B — trade screens only offer picks the worker marks tradable, and say so
 * when a team has none.
 */
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import TradeCenter, { NO_TRADABLE_PICKS_COPY, pickStubsFromIds, selectTradablePicks } from '../TradeCenter.jsx';
import TradeFinder from '../TradeFinder.jsx';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const pick = (id, season, round, tradable, reason = null) => ({ id, season, round, originalOwner: 0, currentOwner: 0, tradable, untradableReason: reason });

describe('TradeCenter pick helpers', () => {
  it('selectTradablePicks drops picks flagged untradable and keeps unflagged (older view state) records', () => {
    const list = [pick('a', 2027, 1, true), pick('b', 2025, 1, false, 'past_season'), { id: 'c', season: 2028, round: 2 }, null];
    expect(selectTradablePicks(list).map((p) => p.id)).toEqual(['a', 'c']);
    expect(selectTradablePicks(undefined)).toEqual([]);
  });

  it('pickStubsFromIds keeps only still-tradable picks once the inventory is known; passes ids through before that', () => {
    const map = new Map([['a', pick('a', 2027, 1, true)]]);
    expect(pickStubsFromIds(['a', 'spent', 'gone'], map, true).map((p) => p.id)).toEqual(['a']);
    expect(pickStubsFromIds(['a', 'x'], map, false)).toEqual([map.get('a'), { id: 'x' }]);
    expect(pickStubsFromIds(null, map, true)).toEqual([]);
  });
});

describe('TradeCenter pick selectors', () => {
  const player = (id, name) => ({ id, name, pos: 'WR', ovr: 75, age: 26, contract: { baseAnnual: 4 } });
  const team = (id, abbr, roster, picks) => ({ id, name: `Team ${id}`, abbr, wins: 4, losses: 4, ties: 0, capRoom: 30, roster, picks });
  const USER = team(0, 'USR', [player(1, 'Mine Guy')], [pick('u-2027-r1', 2027, 1, true), pick('u-2025-r1', 2025, 1, false, 'past_season')]);
  const AI = team(1, 'OPP', [player(2, 'Their Guy')], [pick('o-2026-r1', 2026, 1, false, 'used_in_draft'), pick('o-2025-r2', 2025, 2, false, 'past_season')]);
  const league = { year: 2026, season: 2026, week: 3, phase: 'regular', userTeamId: 0, teams: [USER, AI], incomingTradeOffers: [], inboundTradeOffers: [], settings: { tradeDeadlineWeek: 9 } };
  const actions = {
    getRoster: vi.fn(async (tid) => { const t = Number(tid) === 0 ? USER : AI; return { payload: { team: t, players: t.roster } }; }),
    submitTrade: vi.fn(async () => ({ payload: { accepted: false } })),
    acceptIncomingTrade: vi.fn(), counterIncomingTrade: vi.fn(), toggleTradeBlock: vi.fn(async () => ({})), save: vi.fn(),
  };

  it('lists only tradable picks, and shows the empty state for a side with none', async () => {
    const { container, findByText } = render(<TradeCenter league={league} actions={actions} />);
    expect(await findByText('Their Assets · You Receive')).toBeTruthy();
    await waitFor(() => expect(screen.getByTestId('trade-pick-empty-their')).toBeTruthy());
    expect(screen.getByTestId('trade-pick-empty-their').textContent).toBe(NO_TRADABLE_PICKS_COPY);
    expect(screen.queryByTestId('trade-pick-empty-my')).toBeNull();

    const pickSelects = [...container.querySelectorAll('select')]
      .filter((s) => ['Select pick…', 'No tradable picks'].includes(s.options[0]?.textContent));
    expect(pickSelects).toHaveLength(2);
    const [mine, theirs] = pickSelects.map((s) => [...s.options].map((o) => o.value).filter(Boolean));
    expect(mine).toEqual(['u-2027-r1']);
    expect(theirs).toEqual([]);
    expect(pickSelects[1].options[0].textContent).toBe('No tradable picks');
  });
});

describe('TradeFinder outgoing picks', () => {
  const finderLeague = (picks) => ({ year: 2026, week: 1, userTeamId: 0, teams: [
    { id: 0, name: 'Alphas', abbr: 'AAA', roster: [], capRoom: 100, picks },
    { id: 1, name: 'Betas', abbr: 'BBB', roster: [], capRoom: 100, picks: [] },
  ] });

  it('offers only tradable picks', () => {
    render(<TradeFinder league={finderLeague([pick('f', 2027, 1, true), pick('p', 2025, 1, false, 'past_season')])} workspace={{ partnerTeamId: 1 }} />);
    // Labels show the draft year (stored season + 1).
    expect(screen.getByRole('button', { name: '2028 R1 pick' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '2026 R1 pick' })).toBeNull();
    expect(screen.queryByTestId('trade-finder-no-tradable-picks')).toBeNull();
  });

  it('shows an empty state when every pick is spent', () => {
    render(<TradeFinder league={finderLeague([pick('p', 2025, 1, false, 'past_season')])} workspace={{ partnerTeamId: 1 }} />);
    expect(screen.getByTestId('trade-finder-no-tradable-picks').textContent).toMatch(/No tradable picks/);
  });
});
