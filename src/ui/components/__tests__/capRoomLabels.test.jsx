/** @vitest-environment jsdom */
/** PR L1a-2 — each cap figure says which season it is for and whether pending offers are in it. */
import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import ContractCenter from '../ContractCenter.jsx';
import FreeAgency from '../FreeAgency.jsx';

const league = {
  year: 2026, week: 3, phase: 'regular', userTeamId: 4, settings: {}, incomingTradeOffers: [], pendingOffers: [],
  teams: [{ id: 4, name: 'User Club', abbr: 'USR', wins: 2, losses: 0, ties: 0, capTotal: 301.2, capUsed: 261.2, capRoom: 40, projectedCapRoomNextYear: 65, deadCap: 0, roster: [], picks: [] }],
};
const pills = () => [...document.querySelectorAll('.app-screen-meta-pill')].map((el) => el.textContent.trim());

afterEach(cleanup);

it('Free Agency separates room now from room after pending offers', async () => {
  const payload = { phase: 'free_agency', freeAgents: [], pendingOffers: [], capSummary: { capRoom: 40, reservedPendingCap: 12, effectiveCapRoom: 28 } };
  render(<FreeAgency league={league} userTeamId={4} actions={{ getFreeAgents: vi.fn(async () => ({ payload })) }} />);
  await screen.findByText('After pending offers');
  expect(pills()).toEqual(expect.arrayContaining(['Cap room now (2026) $40.0M', 'After pending offers $28.0M', 'Phase Free Agency']));
  expect(document.body.textContent).toContain('Cap room now (2026): $40.0M');
});

it('Contract Center names the season its projection is for', () => {
  render(<ContractCenter league={league} team={league.teams[0]} actions={{}} />);
  expect(document.body.textContent).toMatch(/Projected 2027 cap room\s*\$65\.0M/);
});
