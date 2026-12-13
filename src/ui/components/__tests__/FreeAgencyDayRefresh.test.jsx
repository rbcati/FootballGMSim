/** @vitest-environment jsdom */
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, waitFor } from '@testing-library/react';
import FreeAgency from '../FreeAgency.jsx';

/**
 * PR E: advancing a free-agency day changes only league.freeAgencyState.day
 * (the user's team object is unchanged). The page must refetch its pool and
 * show the new day without a remount.
 */
describe('FreeAgency — day advance refresh', () => {
  afterEach(cleanup);

  const team = { id: 1, abbr: 'CHI', capRoom: 30, roster: [] };
  const league = (day, complete = false) => ({
    userTeamId: 1,
    week: 1,
    phase: 'free_agency',
    teams: [team],
    freeAgencyState: { day, maxDays: 5, complete },
  });

  it('refetches and relabels when freeAgencyState.day changes', async () => {
    let serverDay = 1;
    const actions = {
      getFreeAgents: vi.fn(async () => ({
        payload: { freeAgents: [], phase: 'free_agency', faDay: serverDay, faMaxDays: 5, pendingOffers: [] },
      })),
      getRoster: vi.fn(async () => ({ payload: { players: [] } })),
    };
    const view = render(<FreeAgency userTeamId={1} league={league(1)} actions={actions} />);
    await waitFor(() => expect(actions.getFreeAgents).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(view.container.textContent).toMatch(/Free Agency: Day 1 of 5/));

    serverDay = 2;
    view.rerender(<FreeAgency userTeamId={1} league={league(2)} actions={actions} />);
    await waitFor(() => expect(actions.getFreeAgents).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(view.container.textContent).toMatch(/Free Agency: Day 2 of 5/));
    expect(view.container.textContent).toMatch(/Advance Day 2/);

    // Same day again: no extra fetch.
    view.rerender(<FreeAgency userTeamId={1} league={league(2)} actions={actions} />);
    expect(actions.getFreeAgents).toHaveBeenCalledTimes(2);
  });

  it('shows the league day even before the stale local pool is replaced', async () => {
    const actions = {
      getFreeAgents: vi.fn(async () => ({ payload: { freeAgents: [], phase: 'free_agency', faDay: 1, faMaxDays: 5 } })),
      getRoster: vi.fn(async () => ({ payload: { players: [] } })),
    };
    const view = render(<FreeAgency userTeamId={1} league={league(1)} actions={actions} />);
    await waitFor(() => expect(view.container.textContent).toMatch(/Day 1 of 5/));
    view.rerender(<FreeAgency userTeamId={1} league={league(3)} actions={actions} />);
    await waitFor(() => expect(view.container.textContent).toMatch(/Day 3 of 5/));
  });
});
