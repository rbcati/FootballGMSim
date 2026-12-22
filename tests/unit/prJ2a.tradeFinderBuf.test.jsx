/** @vitest-environment jsdom */
/**
 * PR J2a — Buffalo is team id 0. It must work as a trade partner like any
 * other team, "no partner" must never turn into Buffalo, and one partner's
 * players must never show up under another.
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, waitFor, within } from '@testing-library/react';
import TradeCenter from '../../src/ui/components/TradeCenter.jsx';
import TradeFinder from '../../src/ui/components/TradeFinder.jsx';
import TradeWorkspace from '../../src/ui/components/TradeWorkspace.jsx';

vi.mock('../../src/ui/components/FaceAvatar.jsx', () => ({ default: () => null }));

const ARI = 28;
const player = (id, teamId, name, pos = 'WR') => ({ id, teamId, name, pos, age: 26, ovr: 80, potential: 84, contract: { baseAnnual: 5, years: 2, yearsTotal: 3 } });
const team = (id, abbr, name) => ({
  id, abbr, name, wins: 4, losses: 4, ties: 0, ovr: 80, capRoom: 40, capUsed: 261, capTotal: 301, picks: [],
  roster: [player(id * 100 + 1, id, `${abbr} One`), player(id * 100 + 2, id, `${abbr} Two`, 'QB')],
});
const teams = [team(0, 'BUF', 'Buffalo'), team(1, 'MIA', 'Miami'), team(5, 'CIN', 'Cincinnati'), team(ARI, 'ARI', 'Arizona')];
const league = { userTeamId: 5, phase: 'regular', week: 4, year: 2026, teams, incomingTradeOffers: [], inboundTradeOffers: [] };
const rosterReply = (id) => ({ payload: { team: teams.find((t) => t.id === id), players: teams.find((t) => t.id === id).roster } });

let actions;
beforeEach(() => { actions = { getRoster: vi.fn(async (id) => rosterReply(id)), save: vi.fn() }; });
afterEach(cleanup);

const partnerSelect = (view) => view.getAllByRole('combobox').find((el) => within(el).queryByText('Select a team…'));
const proposeButtons = (view) => view.queryAllByRole('button', { name: 'Propose Trade' });

describe('Trade Builder', () => {
  it.each([[0, 'BUF'], [1, 'MIA']])('loads partner %i (%s) from the dropdown and can propose', async (id, abbr) => {
    const view = render(<TradeCenter league={league} actions={actions} initialTradeContext={{ partnerTeamId: ARI }} />);
    await waitFor(() => expect(view.container.textContent).toContain('ARI One'));
    fireEvent.change(partnerSelect(view), { target: { value: String(id) } });
    await waitFor(() => expect(view.container.textContent).toContain(`${abbr} One`));
    expect(actions.getRoster).toHaveBeenCalledWith(id);
    expect(view.container.textContent).not.toContain('ARI One');
    expect(view.container.textContent).toContain('Working with');
    expect(proposeButtons(view).length).toBeGreaterThan(0);
  });

  it('opens on Buffalo when the workspace already points there', async () => {
    const view = render(<TradeCenter league={league} actions={actions} initialTradeContext={{ partnerTeamId: 0 }} />);
    await waitFor(() => expect(view.container.textContent).toContain('BUF One'));
    expect(partnerSelect(view).value).toBe('0');
  });

  it('ignores a slow roster reply for a partner the user has left', async () => {
    let releaseArizona;
    actions.getRoster = vi.fn((id) => (id === ARI
      ? new Promise((resolve) => { releaseArizona = () => resolve(rosterReply(ARI)); })
      : Promise.resolve(rosterReply(id))));
    const view = render(<TradeCenter league={league} actions={actions} initialTradeContext={{ partnerTeamId: ARI }} />);
    fireEvent.change(partnerSelect(view), { target: { value: '0' } });
    await waitFor(() => expect(view.container.textContent).toContain('BUF One'));
    await act(async () => { releaseArizona(); });
    expect(view.container.textContent).toContain('BUF One');
    expect(view.container.textContent).not.toContain('ARI One');
  });

  it('drops the old partner\'s players from the package when an offer opens another team', async () => {
    const onChange = vi.fn();
    const offer = { id: 'o1', offeringTeamId: 0, offeringTeamAbbr: 'BUF', offering: { playerIds: [1] }, receiving: { playerIds: [501] } };
    const view = render(
      <TradeCenter league={{ ...league, incomingTradeOffers: [offer] }} actions={actions} onTradeContextChange={onChange}
        initialTradeContext={{ partnerTeamId: ARI, incomingPlayerIds: [2801], outgoingPlayerIds: [501] }} />,
    );
    await waitFor(() => expect(view.container.textContent).toContain('ARI One'));
    fireEvent.click(view.getByRole('button', { name: 'Open Team' }));
    await waitFor(() => expect(view.container.textContent).toContain('BUF One'));
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ partnerTeamId: 0, incomingPlayerIds: [], outgoingPlayerIds: [501] }));
  });
});

describe('Trade Finder', () => {
  const renderFinder = (workspace) => {
    const onWorkspaceChange = vi.fn();
    const props = { league, actions, onWorkspaceChange, onOpenTradeCenter: vi.fn() };
    const view = render(<TradeFinder {...props} workspace={workspace} />);
    return { view, onWorkspaceChange, rerender: (next) => view.rerender(<TradeFinder {...props} workspace={next} />) };
  };
  const partnerCard = (view, name) => view.getAllByRole('button', { name: 'Open in Builder' })
    .map((btn) => btn.parentElement.parentElement).find((card) => within(card).queryByText(name));

  it('treats null as no partner, not as Buffalo', () => {
    const { view } = renderFinder({ partnerTeamId: null });
    expect(view.container.textContent).not.toContain('Active Package vs');
  });

  it.each([[0, 'BUF'], [1, 'MIA']])('shows partner %i as %s', (id, abbr) => {
    const { view } = renderFinder({ partnerTeamId: id });
    expect(view.container.textContent).toContain(`Active Package vs ${abbr}`);
  });

  it('picks up a change from no partner to Buffalo', () => {
    const { view, rerender } = renderFinder({ partnerTeamId: null });
    rerender({ partnerTeamId: 0 });
    expect(view.container.textContent).toContain('Active Package vs BUF');
  });

  it('starts a new partner with no players from the last one', () => {
    const { view, onWorkspaceChange } = renderFinder({ partnerTeamId: ARI, incomingPlayerIds: [2801] });
    fireEvent.click(within(partnerCard(view, 'Buffalo')).getByRole('button', { name: 'Open in Builder' }));
    expect(onWorkspaceChange).toHaveBeenLastCalledWith(expect.objectContaining({ partnerTeamId: 0, incomingPlayerIds: [] }));
  });

  it('keeps the chosen players when the same partner is opened again', () => {
    const { view, onWorkspaceChange } = renderFinder({ partnerTeamId: 0, incomingPlayerIds: [1] });
    fireEvent.click(within(partnerCard(view, 'Buffalo')).getByRole('button', { name: 'Open in Builder' }));
    expect(onWorkspaceChange).toHaveBeenLastCalledWith(expect.objectContaining({ partnerTeamId: 0, incomingPlayerIds: [1] }));
  });
});

describe('Trade Workspace header', () => {
  const partnerShown = (view) => view.container.textContent.match(/Partner\s*(None|[A-Z]{3})/)?.[1];

  it('shows None until a partner is chosen, then BUF for team 0', () => {
    const none = render(<TradeWorkspace league={league} actions={actions} />);
    expect(partnerShown(none)).toBe('None');
    cleanup();
    const buffalo = render(<TradeWorkspace league={league} actions={actions} initialPartnerTeamId={0} />);
    expect(partnerShown(buffalo)).toBe('BUF');
  });
});
