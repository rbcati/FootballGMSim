/** @vitest-environment jsdom */
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { getAppShellContext } from '../../utils/appShellContext.js';
import FranchiseSummaryPanel from '../FranchiseSummaryPanel.jsx';
import CapManager from '../CapManager.jsx';
import TradeWorkspace from '../TradeWorkspace.jsx';
import FreeAgency from '../FreeAgency.jsx';
import GMAdvisor from '../GMAdvisor.jsx';

/**
 * Cross-screen baseline cap consistency: for one hydrated team/season state
 * (the shape buildViewState emits), every screen shows the same capRoom and,
 * where shown, the same capTotal / capUsed — the worker's canonical values.
 * Unavailable data renders "—" everywhere, never $0 or a $200M/$255M ceiling.
 */
const USER = 4;
// Deliberately NOT the user team and listed first: screens must not read teams[0].
const OTHER = { id: 9, name: 'Other Club', abbr: 'OTH', conf: 0, div: 0, wins: 1, losses: 1, ties: 0, capTotal: 301.2, capUsed: 150, capRoom: 151.2, deadCap: 0, roster: [], picks: [] };

function hydratedLeague(userOverrides = {}) {
  return {
    year: 2026,
    week: 3,
    phase: 'regular',
    userTeamId: USER,
    settings: {},
    incomingTradeOffers: [],
    pendingOffers: [],
    teams: [
      OTHER,
      {
        id: USER,
        name: 'User Club',
        abbr: 'USR',
        conf: 0,
        div: 0,
        wins: 2,
        losses: 0,
        ties: 0,
        // capUsed = cap hits (23 + 260.67) + staff 1.5 + dead 3.4 = 288.57; capRoom = 301.2 - 288.57
        capTotal: 301.2,
        capUsed: 288.57,
        capRoom: 12.63,
        deadCap: 3.4,
        roster: [
          { id: 1, name: 'Cap QB', pos: 'QB', ovr: 82, age: 28, teamId: USER, status: 'active', contract: { baseAnnual: 20, signingBonus: 9, yearsTotal: 3, years: 1 } },
        ],
        picks: [],
        ...userOverrides,
      },
    ],
  };
}

const ROOM = '$12.6M';
const TOTAL = '$301.2M';
const USED = '$288.6M';
const DEAD = '$3.4M';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function advisorPrompt(league) {
  const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ choices: [{ message: { content: 'ok' } }] }) }));
  vi.stubGlobal('fetch', fetchMock);
  vi.stubGlobal('requestAnimationFrame', (cb) => cb());
  render(<GMAdvisor league={league} leagueState={league} />);
  fireEvent.click(screen.getByText('💰 Cap Space'));
  await waitFor(() => expect(fetchMock).toHaveBeenCalled());
  const body = JSON.parse(fetchMock.mock.calls[0][1].body);
  cleanup();
  return body.messages[1].content;
}

async function freeAgencyBanner(league) {
  const actions = { getFreeAgents: vi.fn(() => Promise.resolve({ payload: { phase: 'free_agency', freeAgents: [] } })) };
  render(<FreeAgency league={league} userTeamId={USER} actions={actions} />);
  const room = await screen.findByTestId('fa-cap-banner-room');
  const text = room.textContent;
  const page = document.body.textContent;
  cleanup();
  return { text, page };
}

describe('baseline cap snapshot is identical across screens', () => {
  it('Header, Franchise Summary, Salary Cap, Free Agency, Trades and GM Advisor agree on the hydrated snapshot', async () => {
    const league = hydratedLeague();

    // Header cap pill
    expect(getAppShellContext(league).capSummary).toBe(`${ROOM} room`);

    // Franchise Summary
    render(<FranchiseSummaryPanel league={league} />);
    expect(screen.getByTestId('franchise-summary-cap-room').textContent).toBe(ROOM);
    expect(screen.getByTestId('franchise-summary-payroll').textContent).toBe(USED);
    expect(screen.getByTestId('franchise-summary-dead-money').textContent).toBe(DEAD);
    cleanup();

    // Salary Cap (CapManager)
    render(<CapManager league={league} actions={{}} />);
    expect(screen.getByTestId('cap-manager-room').textContent).toBe(ROOM);
    expect(screen.getByTestId('cap-manager-total').textContent).toBe(TOTAL);
    expect(screen.getByTestId('cap-manager-used').textContent).toBe(USED);
    expect(screen.getByTestId('cap-manager-dead').textContent).toBe(DEAD);
    cleanup();

    // Trade Workspace (baseline, separate from any trade preview)
    render(<TradeWorkspace league={league} actions={{}} initialView="Summary" />);
    expect(screen.getByTestId('trade-summary-cap-room').textContent).toBe(ROOM);
    cleanup();

    // Free Agency banner
    const fa = await freeAgencyBanner(league);
    expect(fa.text).toBe(ROOM);
    expect(fa.page).toContain(`League Ceiling: ${TOTAL}`);
    expect(fa.page).toContain(`Used: ${USED} (incl. dead ${DEAD})`);

    // GM Advisor prompt context
    const prompt = await advisorPrompt(league);
    expect(prompt).toContain(`Salary Cap Used: ${USED} of ${TOTAL}`);
    expect(prompt).toContain(`Cap Space Remaining: ${ROOM}`);
    expect(prompt).toContain(`Dead Cap: ${DEAD}`);
    expect(prompt).not.toContain('$200M');
  });

  it('every screen renders "—" (never $0, $200M or $255M) when the snapshot is unavailable', async () => {
    const league = hydratedLeague({ capTotal: undefined, capUsed: undefined, capRoom: undefined, deadCap: undefined });

    expect(getAppShellContext(league).capSummary).toBe('— room');

    render(<FranchiseSummaryPanel league={league} />);
    expect(screen.getByTestId('franchise-summary-cap-room').textContent).toBe('—');
    cleanup();

    render(<CapManager league={league} actions={{}} />);
    expect(screen.getByTestId('cap-manager-room').textContent).toBe('—');
    expect(screen.getByTestId('cap-manager-total').textContent).toBe('—');
    cleanup();

    render(<TradeWorkspace league={league} actions={{}} initialView="Summary" />);
    expect(screen.getByTestId('trade-summary-cap-room').textContent).toBe('—');
    cleanup();

    const fa = await freeAgencyBanner(league);
    expect(fa.text).toBe('—');
    expect(fa.page).not.toMatch(/\$255|\$200M/);

    const prompt = await advisorPrompt(league);
    expect(prompt).toContain('Cap Space Remaining: unknown');
    expect(prompt).not.toMatch(/\$200M|\$255/);
  });

  it('a legitimate $0.0M cap room stays $0.0M on every screen', async () => {
    const league = hydratedLeague({ capUsed: 301.2, capRoom: 0 });
    expect(getAppShellContext(league).capSummary).toBe('$0.0M room');
    render(<FranchiseSummaryPanel league={league} />);
    expect(screen.getByTestId('franchise-summary-cap-room').textContent).toBe('$0.0M');
    cleanup();
    render(<CapManager league={league} actions={{}} />);
    expect(screen.getByTestId('cap-manager-room').textContent).toBe('$0.0M');
    cleanup();
    render(<TradeWorkspace league={league} actions={{}} initialView="Summary" />);
    expect(screen.getByTestId('trade-summary-cap-room').textContent).toBe('$0.0M');
    cleanup();
    expect((await freeAgencyBanner(league)).text).toBe('$0.0M');
    expect(await advisorPrompt(league)).toContain('Cap Space Remaining: $0.0M');
  });
});
