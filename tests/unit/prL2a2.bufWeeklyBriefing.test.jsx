/** @vitest-environment jsdom */
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';

const worker = vi.hoisted(() => ({ current: null }));
vi.mock('../../src/ui/hooks/useWorker.js', () => ({ useWorker: () => worker.current }));
vi.mock('../../src/ui/components/LeagueDashboard.jsx', () => ({ default: () => null }));
vi.mock('../../src/ui/components/PostGameSummary.jsx', () => ({
  default: ({ gameResult }) => <div data-testid="briefing">{`W${gameResult.week} ${gameResult.awayAbbr} ${gameResult.awayScore} @ ${gameResult.homeAbbr} ${gameResult.homeScore}`}</div>,
}));

import App from '../../src/ui/App.jsx';

const teams = [{ id: 0, abbr: 'BUF', name: 'Buffalo', roster: [] }, { id: 1, abbr: 'MIA', name: 'Miami', roster: [] }, { id: 2, abbr: 'NYJ', name: 'New York', roster: [] }];

function mockWorker({ userTeamId, lastResults, phase = 'regular' }) {
  const actions = new Proxy({ getBoxScore: vi.fn().mockResolvedValue(null) }, { get: (target, key) => (target[key] ??= vi.fn()) });
  worker.current = {
    actions,
    state: {
      workerReady: true, hasSave: true, busy: false, simulating: false, notifications: [], gameEvents: [], lastSimWeek: 1, lastResults,
      league: { activeLeagueId: 'save_slot_1', seasonId: 's1', year: 2026, week: 2, phase, userTeamId, teams, schedule: { weeks: [] } },
    },
  };
}

async function renderApp(options) {
  window.localStorage.setItem('footballgm_active_slot_v1', 'save_slot_1'); // past the save screen
  mockWorker(options);
  await act(async () => { render(<App />); });
}

afterEach(() => { cleanup(); window.localStorage.clear(); });

describe('PR L2a-2 weekly briefing for team id 0', () => {
  const bufGame = [{ homeId: 0, awayId: 1, homeScore: 24, awayScore: 17 }];

  it.each([[0], [1]])('opens after a simulated week for user team id %s', async (userTeamId) => {
    await renderApp({ userTeamId, lastResults: bufGame });
    await waitFor(() => expect(screen.getByTestId('briefing').textContent).toBe('W1 MIA 17 @ BUF 24'));
  });

  it.each([[null], [undefined]])('stays closed when the user team is %s', async (userTeamId) => {
    await renderApp({ userTeamId, lastResults: bufGame });
    expect(screen.queryByTestId('briefing')).toBeNull();
  });

  it('stays closed when Buffalo had no game, and before any week is played', async () => {
    await renderApp({ userTeamId: 0, lastResults: [{ homeId: 1, awayId: 2, homeScore: 3, awayScore: 0 }] });
    expect(screen.queryByTestId('briefing')).toBeNull();
    cleanup();
    await renderApp({ userTeamId: 0, lastResults: [] });
    expect(screen.queryByTestId('briefing')).toBeNull();
  });
});

describe('PR L2a-2 header phase chip', () => {
  it.each([['draft_combine', 'Draft Combine'], ['offseason_resign', 'Re-Signing'], ['regular', 'Regular Season']])('shows %s as "%s"', async (phase, label) => {
    await renderApp({ userTeamId: 0, lastResults: [], phase });
    expect(screen.getAllByText(label).length).toBeGreaterThan(0);
    expect(document.body.textContent).not.toMatch(/draft_combine|offseason_resign/);
  });
});
