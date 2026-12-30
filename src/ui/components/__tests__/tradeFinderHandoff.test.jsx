/** @vitest-environment jsdom */
/**
 * PR L1a-2 — Trade Finder: trade-window lock, package handoff to Builder,
 * cap filters and readable labels.
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor, within } from '@testing-library/react';
import { buildTradeFinderAnalysis } from '../../../core/trades/tradeFinderAnalysis.js';
import TradeFinder from '../TradeFinder.jsx';
import TradeWorkspace from '../TradeWorkspace.jsx';

vi.mock('../FaceAvatar.jsx', () => ({ default: () => null }));
vi.mock('../../../core/trades/tradeFinderAnalysis.js', () => ({ buildTradeFinderAnalysis: vi.fn() }));

const player = (id, teamId, name, pos = 'WR') => ({ id, teamId, name, pos, age: 26, ovr: 80, potential: 84, contract: { baseAnnual: 5, years: 2, yearsTotal: 3 } });
const PICK = { id: 'pk-2', round: 2, season: 2026, tradable: true };
const teams = [
  { id: 1, abbr: 'USR', name: 'Users', wins: 4, losses: 4, ties: 0, capRoom: 40, picks: [{ id: 'pk-1', round: 1, season: 2026, tradable: true }, PICK], roster: [player(101, 1, 'Send One'), player(102, 1, 'Keep Two', 'QB')] },
  { id: 2, abbr: 'AAA', name: 'Alphas', wins: 4, losses: 4, ties: 0, capRoom: 40, picks: [], roster: [player(201, 2, 'Alpha One')] },
  { id: 3, abbr: 'BBB', name: 'Betas', wins: 4, losses: 4, ties: 0, capRoom: 40, picks: [], roster: [player(301, 3, 'Beta One'), player(302, 3, 'Beta Two', 'CB')] },
];
const baseLeague = { userTeamId: 1, phase: 'regular', week: 4, year: 2026, settings: { tradeDeadlineWeek: 9 }, teams, incomingTradeOffers: [], inboundTradeOffers: [] };

const idea = (id, over = {}) => ({
  id, targetPlayerId: 302, targetPlayerName: `Target ${id}`, targetTeamId: 3, targetTeamAbbr: 'BBB', targetPos: 'CB', targetAge: 26, targetOVR: 80,
  outgoingPlayerIds: [101], outgoingPickIds: ['pk-2'], outgoingAssets: [], outgoingSummary: 'WR Send One', packageAssetCount: 2,
  valueMatch: 'fair', valueDeltaLabel: 'near fair value', packageType: 'player_plus_pick', roleFit: 'depth_patch', feasibilityLabel: 'likely_reasonable',
  recommendation: 'consider', reason: 'Possible package to address CB.', confidence: 'high', confidenceReasons: [], warnings: [], fitScore: 88,
  capImpact: 0, capImpactLabel: 'cap neutral', projectedCapRoomAfterTrade: 40, needFitTag: 'team_need', ...over,
});
const analysis = (tradeIdeas, biggestNeed = { pos: 'CB', needScore: 30 }) => ({ summary: { biggestNeed }, tradeIdeas });

let actions;
beforeEach(() => {
  buildTradeFinderAnalysis.mockReturnValue(analysis([idea('a')]));
  actions = { getRoster: vi.fn(async (id) => { const team = teams.find((t) => t.id === id); return { payload: { team, players: team.roster } }; }) };
});
afterEach(cleanup);

const finder = (league = {}, props = {}) => render(<TradeFinder league={{ ...baseLeague, ...league }} workspace={{ partnerTeamId: null }} {...props} />);
const button = (view, name) => view.getAllByRole('button', { name })[0];
const BUILD_ACTIONS = ['Use Framework', 'Open in Builder', 'Prefill in Builder', 'Ask what they would offer', 'Make this deal work'];
const visibleTargets = (view) => [...view.container.textContent.matchAll(/CB Target (\w+)/g)].map((m) => m[1]);

describe('trade window lock', () => {
  it.each([['after the deadline', { week: 10 }], ['in the playoffs', { phase: 'playoffs', week: 19 }]])('shows the reason and disables build actions %s', (_when, league) => {
    const onOpenTradeCenter = vi.fn();
    const view = finder(league, { onOpenTradeCenter });
    expect(view.getByTestId('trade-finder-lock-banner').textContent).toContain('The trade deadline passed after Week 9.');
    for (const name of BUILD_ACTIONS) {
      for (const btn of view.getAllByRole('button', { name })) {
        expect(btn.disabled).toBe(true);
        fireEvent.click(btn);
      }
    }
    expect(onOpenTradeCenter).not.toHaveBeenCalled();
  });

  it('keeps browsing available while locked', () => {
    const onPlayerSelect = vi.fn();
    const view = finder({ week: 10 }, { onPlayerSelect });
    fireEvent.click(button(view, 'Cap relief'));
    expect(visibleTargets(view)).toEqual([]);
    expect(view.getByTestId('trade-finder-empty').textContent).toContain('No frameworks match this filter.');
    fireEvent.click(button(view, 'Show all'));
    expect(view.queryByTestId('trade-finder-empty')).toBeNull();
    fireEvent.click(button(view, 'Open Player'));
    expect(onPlayerSelect).toHaveBeenCalledWith(302, expect.anything());
  });

  it.each([['through deadline week', { week: 9 }], ['under commissioner override', { week: 12, commissionerMode: true }]])('stays open %s', (_when, league) => {
    const view = finder(league);
    expect(view.queryByTestId('trade-finder-lock-banner')).toBeNull();
    for (const name of BUILD_ACTIONS) expect(button(view, name).disabled).toBe(false);
  });
});

describe('handoff to Builder', () => {
  const builderShows = async (view, { partner, incoming, outgoing, pick }) => {
    await waitFor(() => expect(view.getByRole('checkbox', { name: `Remove ${incoming}` }).checked).toBe(true));
    expect(view.container.textContent).toMatch(new RegExp(`Partner\\s*${partner}`));
    if (outgoing) expect(view.getByRole('checkbox', { name: `Remove ${outgoing}` }).checked).toBe(true);
    fireEvent.click(view.getByRole('button', { name: 'Summary', exact: true }));
    expect(view.container.textContent).toContain(`Sending ${outgoing ? 1 : 0} player(s) + ${pick ? 1 : 0} pick(s), targeting 1 player(s).`);
  };

  it('Use Framework passes partner, players and picks even to a zero-argument callback', () => {
    const received = [];
    // A callback declared without parameters has length 0; it used to be skipped.
    finder({}, { onOpenTradeCenter: (...args) => received.push(...args) }).getByRole('button', { name: 'Use Framework' }).click();
    expect(received).toEqual([expect.objectContaining({ targetTeamId: 3, targetPlayerIds: [302], outgoingPlayerIds: [101], outgoingPickIds: ['pk-2'] })]);
  });

  it('Use Framework opens Builder with the exact partner, players and pick', async () => {
    const view = render(<TradeWorkspace league={baseLeague} actions={actions} initialPartnerTeamId={2} />);
    fireEvent.click(button(view, 'Use Framework'));
    await builderShows(view, { partner: 'BBB', incoming: 'Beta Two', outgoing: 'Send One', pick: PICK });
  });

  it('Prefill in Builder carries the clicked player and partner', async () => {
    const view = render(<TradeWorkspace league={baseLeague} actions={actions} />);
    const card = view.getByText('CB Beta Two').parentElement.parentElement;
    fireEvent.click(within(card).getByRole('button', { name: 'Prefill in Builder' }));
    await builderShows(view, { partner: 'BBB', incoming: 'Beta Two' });
  });

  it('blocks a framework only when it leaves the user over the cap', () => {
    buildTradeFinderAnalysis.mockReturnValue(analysis([
      idea('over', { feasibilityLabel: 'cap_constrained', capImpact: 20, projectedCapRoomAfterTrade: -0.1 }),
      idea('big', { feasibilityLabel: 'cap_constrained', capImpact: 20, projectedCapRoomAfterTrade: 0 }),
      idea('unknown', { feasibilityLabel: 'cap_constrained', capImpact: null, projectedCapRoomAfterTrade: null }),
    ]));
    const view = finder({}, { onOpenTradeCenter: vi.fn() });
    expect(view.getAllByRole('button', { name: 'Use Framework' }).map((b) => b.disabled)).toEqual([true, false, false]);
    expect(view.getAllByText('Big cap hit')).toHaveLength(3);
  });
});

describe('cap filters, needs and labels', () => {
  it('cap relief shows only cap-saving deals; cap safe shows every deal known to fit under the cap', () => {
    buildTradeFinderAnalysis.mockReturnValue(analysis([
      idea('fits', { capImpact: 6, projectedCapRoomAfterTrade: 34 }),
      idea('tiny', { capImpact: 0.03, projectedCapRoomAfterTrade: 39.97 }),
      idea('dust', { capImpact: -4.4e-16, projectedCapRoomAfterTrade: -4.4e-16 }),
      idea('save', { capImpact: -6, projectedCapRoomAfterTrade: 46 }),
      idea('over', { capImpact: 41, projectedCapRoomAfterTrade: -1 }),
      idea('unknown', { capImpact: null, projectedCapRoomAfterTrade: null }),
    ]));
    const view = finder();
    fireEvent.click(button(view, 'Cap relief'));
    expect(visibleTargets(view)).toEqual(['save']);
    fireEvent.click(button(view, 'Cap safe'));
    expect(visibleTargets(view)).toEqual(['fits', 'tiny', 'dust', 'save']);
    expect(view.getAllByRole('button', { name: 'Use Framework' }).every((b) => !b.disabled)).toBe(true);
  });

  it('still blocks an over-the-cap deal and says whether the team was already over', () => {
    const show = (capRoom, over) => {
      cleanup();
      buildTradeFinderAnalysis.mockReturnValue(analysis([idea('x', over)]));
      const view = finder({ teams: teams.map((t) => (t.id === 1 ? { ...t, capRoom } : t)) });
      expect(view.getByRole('button', { name: 'Use Framework' }).disabled).toBe(true);
      return view.container.textContent;
    };
    expect(show(-10, { capImpact: -4, projectedCapRoomAfterTrade: -6 })).toContain('You would still be over the cap.');
    expect(show(-10, { capImpact: 2, projectedCapRoomAfterTrade: -12 })).toContain('You would still be over the cap.');
    expect(show(5, { capImpact: 8, projectedCapRoomAfterTrade: -3 })).toContain('This deal would put you over the cap.');
  });

  it('switching filters leaves no stale row when one package has two variants', () => {
    buildTradeFinderAnalysis.mockReturnValue(analysis([
      idea('twin', { packageType: 'one_for_one', capImpact: -6 }), idea('twin', { packageType: 'cap_relief', capImpact: -6 }), idea('cost', { capImpact: 6 }),
    ]));
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const view = finder({}, { onOpenTradeCenter: vi.fn() });
    expect(visibleTargets(view)).toEqual(['twin', 'twin', 'cost']);
    fireEvent.click(button(view, 'Cap relief'));
    expect(visibleTargets(view)).toEqual(['twin', 'twin']);
    fireEvent.click(button(view, 'All'));
    expect(visibleTargets(view)).toEqual(['twin', 'twin', 'cost']);
    expect(errors.mock.calls.flat().join(' ')).not.toMatch(/same key/);
    errors.mockRestore();
  });

  it('the Selected filter shows only the framework last used', () => {
    buildTradeFinderAnalysis.mockReturnValue(analysis([idea('a'), idea('b')]));
    const view = finder({}, { onOpenTradeCenter: vi.fn() });
    fireEvent.click(view.getAllByRole('button', { name: 'Use Framework' })[1]);
    fireEvent.click(button(view, 'Selected'));
    expect(view.getAllByText(/^CB Target \w \(BBB\)$/).map((n) => n.textContent)).toEqual(['CB Target b (BBB)']);
  });

  it('says None pressing when every need score is zero', () => {
    buildTradeFinderAnalysis.mockReturnValue(analysis([], { pos: 'QB', needScore: 0 }));
    expect(finder().container.textContent).toContain('Biggest Need: None pressing');
    cleanup();
    buildTradeFinderAnalysis.mockReturnValue(analysis([], { pos: 'QB', needScore: 1 }));
    expect(finder().container.textContent).toContain('Biggest Need: QB');
  });

  it('renders no raw tokens and names each score', () => {
    const view = finder();
    fireEvent.click(button(view, 'Use Framework'));
    const text = view.container.textContent;
    expect(text).not.toMatch(/[a-z]_[a-z]/);
    expect(text).toContain('Package: Player + pick');
    expect(text).toContain('Role: Depth help');
    expect(text).toContain('Likely acceptable');
    expect(text).toContain('Package score 88');
    expect(text).toMatch(/Partner match \d+/);
    expect(text).not.toMatch(/\bFit \d/);
  });
});
