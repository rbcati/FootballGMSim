/** @vitest-environment jsdom */
/**
 * PR J2a — a deal the worker would refuse cannot be confirmed, and the
 * re-signing table says its prices are estimates.
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import ContractCenter from '../../src/ui/components/ContractCenter.jsx';
import ExtensionNegotiationModal from '../../src/ui/components/ExtensionNegotiationModal.jsx';
import { __resetStableRouteRequestCache } from '../../src/ui/hooks/useStableRouteRequest.js';

vi.mock('../../src/ui/components/FaceAvatar.jsx', () => ({ default: () => null }));
beforeEach(() => __resetStableRouteRequestCache());
afterEach(cleanup);

const terms = { years: 3, yearsTotal: 3, baseAnnual: 20, signingBonus: 9, guaranteedPct: 0.6 }; // $23M hit
const player = { id: 42, name: 'Marcus Lane', pos: 'WR', age: 27, ovr: 88, teamId: 0, contract: { baseAnnual: 18, years: 1, yearsTotal: 4 } };
const team = { id: 0, name: 'Bills', capRoom: 20, capTotal: 301.2, roster: [player] };
const quoteReply = (payload) => vi.fn(async () => ({ type: 'EXTENSION_QUOTE', payload }));
const okQuote = { canCommit: true, terms, capHitDelta: 5, capRoom: 20 };

describe('Re-signing Center', () => {
  const open = (getExtensionQuote) => {
    const actions = { getExtensionQuote, extendContract: vi.fn() };
    const view = render(<ContractCenter league={{ phase: 'offseason_resign', userTeamId: 0, teams: [team], year: 2026 }} actions={actions} />);
    fireEvent.click(view.getByRole('button', { name: 'Extend' }));
    return { view, actions, confirm: () => view.getByRole('button', { name: 'Confirm extension' }) };
  };

  it('labels the table prices as estimates', () => {
    const { view } = open(quoteReply(okQuote));
    const headers = view.getAllByRole('columnheader').map((th) => th.textContent);
    expect(headers).toContain('Ask (estimate)');
    expect(headers).toContain('Projected hit (estimate)');
    expect(headers).not.toContain('Ask');
    expect(view.getByTestId('resign-estimate-note').textContent).toMatch(/estimates/);
  });

  it.each([
    ['the worker cannot commit', quoteReply({ canCommit: false, terms, blockReason: 'Cap room short by $2.0M' }), 'Cap room short by $2.0M'],
    ['the quote fails to load', vi.fn(async () => { throw new Error('Worker timed out'); }), 'Worker timed out'],
  ])('disables Confirm and says why when %s', async (_label, getExtensionQuote, reason) => {
    const { view, actions, confirm } = open(getExtensionQuote);
    await waitFor(() => expect(view.getByRole('alert').textContent).toContain(reason));
    expect(confirm().disabled).toBe(true);
    fireEvent.click(confirm());
    expect(actions.extendContract).not.toHaveBeenCalled();
  });

  it('enables Confirm once the worker can commit', async () => {
    const { confirm } = open(quoteReply(okQuote));
    expect(confirm().disabled).toBe(true);
    await waitFor(() => expect(confirm().disabled).toBe(false));
  });
});

describe('ExtensionNegotiationModal', () => {
  const open = ({ quote = okQuote, ask = terms, reply = { status: 'accepted' }, currentSeason = 2026, subject = player } = {}) => {
    const actions = {
      getExtensionAsk: vi.fn(async () => ({ payload: { ask } })),
      getExtensionQuote: quoteReply(quote),
      extendContract: vi.fn(async () => ({ payload: reply })),
    };
    const view = render(<ExtensionNegotiationModal player={subject} actions={actions} teamId={0} team={team} currentSeason={currentSeason} onClose={() => {}} />);
    return { view, actions, submit: () => view.findByRole('button', { name: 'Submit Offer' }) };
  };

  it('submits an offer the worker can commit, once', async () => {
    const { actions, submit } = open();
    await waitFor(async () => expect((await submit()).disabled).toBe(false));
    fireEvent.click(await submit());
    await waitFor(() => expect(actions.extendContract).toHaveBeenCalledWith(42, 0, terms));
    await waitFor(async () => expect((await submit()).disabled).toBe(true));
    fireEvent.click(await submit());
    expect(actions.extendContract).toHaveBeenCalledTimes(1);
  });

  it('blocks Submit with the worker\'s reason', async () => {
    const { view, actions, submit } = open({ quote: { canCommit: false, terms, blockReason: 'Won\'t negotiate in-season' } });
    await waitFor(() => expect(view.getByRole('alert').textContent).toContain('Won\'t negotiate in-season'));
    fireEvent.click(await submit());
    expect((await submit()).disabled).toBe(true);
    expect(actions.extendContract).not.toHaveBeenCalled();
  });

  it('blocks an ask that costs more than the cap room even when cheaper terms would fit', async () => {
    // Quote: +$5M with $20M of room. This ask adds $16M more than the quoted terms.
    const { view, submit } = open({ ask: { ...terms, baseAnnual: 36 } });
    await waitFor(() => expect(view.getByRole('alert').textContent).toContain('Cap room short by $1.0M (extension adds $21.0M, room is $20.0M)'));
    expect((await submit()).disabled).toBe(true);
  });

  it('blocks Submit while negotiations are frozen', async () => {
    const { submit } = open({ subject: { ...player, negotiationState: { negotiationsFrozenUntilSeason: 2026 } } });
    expect((await submit()).disabled).toBe(true);
  });

  it('asks for a fresh verdict after a counter and lets the user try again', async () => {
    const { actions, submit } = open({ reply: { status: 'counter', reason: 'Close', counter: { ...terms, baseAnnual: 21 } } });
    await waitFor(async () => expect((await submit()).disabled).toBe(false));
    fireEvent.click(await submit());
    await waitFor(() => expect(actions.getExtensionQuote).toHaveBeenCalledTimes(2));
    await waitFor(async () => expect((await submit()).disabled).toBe(false));
    fireEvent.click(await submit());
    await waitFor(() => expect(actions.extendContract).toHaveBeenLastCalledWith(42, 0, { ...terms, baseAnnual: 21 }));
  });

  it('labels base salary and cap hit apart (PR L2a-1)', async () => {
    const { view } = open();
    expect((await view.findByTestId('extension-cap-hit')).textContent).toBe('Cap hit/yr: $23.0M');
    expect(view.getByText('Base/yr: $20.0M')).toBeTruthy();
  });
});
