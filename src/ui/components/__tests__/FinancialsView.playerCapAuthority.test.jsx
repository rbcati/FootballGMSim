/** @vitest-environment jsdom */
/**
 * PR A — Financials shows the worker's player-cap authority to the cent.
 *
 * The team record is built exactly as recalculateTeamCap builds it (payroll,
 * projection, financials), served through the real GET_ROSTER handler, and
 * rendered by FinancialsView. Year +0 must equal capUsed ($0.00 discrepancy),
 * Year +1..+3 must be the stored projection (no staff), and staff payroll
 * must appear as an operating expense, once.
 */
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, waitFor } from '@testing-library/react';
import FinancialsView from '../FinancialsView.jsx';
import { handleGetRoster } from '../../../worker/handlers/rosterHandlers.js';
import { toUI } from '../../../worker/protocol.js';
import { calculateTeamPayroll, normalizeContractDetails, projectTeamFinancials } from '../../../core/contracts/realisticContracts.js';
import { projectTeamPlayerCap, projectedCapRoomNextYearOf } from '../../../core/contracts/playerCapProjection.js';
import { computeStaffPayroll } from '../../../core/staff-system.js';
import { generateSlottedRookieContract } from '../../../core/contracts/rookieWageScale.js';
import { makeCtx, makeFakeCache, makeFaMeta, makeUserTeam } from '../../../../tests/unit/worker/handlers/testContext.js';

const fmt = (val) => `${val < 0 ? '-' : ''}$${Math.abs(val).toFixed(2)}M`;
const staffMember = (roleKey, annualSalary) => ({ roleKey, name: roleKey, contract: { annualSalary, years: 2 }, annualSalary });

function buildLeague() {
  const players = [
    { id: 1, name: 'Vet QB', pos: 'QB', age: 29, ovr: 85, status: 'active', teamId: 4, contract: { baseAnnual: 31.4, signingBonus: 12, years: 3, yearsRemaining: 3, yearsTotal: 4 } },
    { id: 2, name: 'Vet WR', pos: 'WR', age: 27, ovr: 80, status: 'active', teamId: 4, contract: { baseAnnual: 9.25, signingBonus: 1, years: 1, yearsRemaining: 1, yearsTotal: 3, incentives: [{ amount: 0.5, capTreatment: 'likely' }] } },
    { id: 3, name: 'Legacy LB', pos: 'LB', age: 30, ovr: 70, status: 'active', teamId: 4, baseAnnual: 1.2, contract: { years: 2, yearsTotal: 2, salary: 2.2, amount: 2.2 } },
    { id: 4, name: 'Rookie One', pos: 'QB', age: 22, ovr: 72, status: 'active', teamId: 4, contract: generateSlottedRookieContract(1) },
    { id: 5, name: 'Rookie Seventeen', pos: 'CB', age: 22, ovr: 68, status: 'active', teamId: 4, contract: generateSlottedRookieContract(17) },
  ];
  const scout = staffMember('scoutDirector', 3.3);
  const trainer = staffMember('headTrainer', 1.9);
  const staff = {
    headCoach: staffMember('headCoach', 4.1), offCoordinator: staffMember('offCoordinator', 2.3),
    scoutDirector: scout, leadScout: scout, proScout: scout, headTrainer: trainer, capAdvisor: trainer,
  };
  const economy = { baseSalaryCap: 301.2, currentSalaryCap: 301.2, annualCapGrowthRate: 0.035 };
  const deadCap = 3.75;
  const deadMoneyNextYear = 1.25;
  // recalculateTeamCap, step for step.
  const staffPayroll = computeStaffPayroll(staff);
  const payroll = calculateTeamPayroll({
    roster: players.map((p) => ({ ...p, contract: normalizeContractDetails(p.contract ?? {}, p) })),
    staffPayroll, deadCap, capFloor: 210, capLimit: 301.2,
  });
  const playerCapProjection = projectTeamPlayerCap({ roster: players, capLimit: 301.2, deadCap, deadMoneyNextYear, economy, season: 2026 });
  const team = makeUserTeam({
    id: 4, name: 'Mixed Mustangs', abbr: 'MIX', staff, capTotal: 301.2, deadCap, deadMoneyNextYear,
    capUsed: payroll.totalPayroll, capRoom: payroll.capSpace, playerPayroll: payroll.playerPayroll, staffPayroll: payroll.staffPayroll,
    capFloor: 210, capStatus: payroll.belowFloor ? 'below_floor' : 'healthy', playerCapProjection,
    projectedCapRoomNextYear: projectedCapRoomNextYearOf(playerCapProjection),
    financials: projectTeamFinancials({ payroll: payroll.totalPayroll, staffPayroll: payroll.staffPayroll, deadCap: payroll.deadCap }),
  });
  const cache = makeFakeCache({ meta: makeFaMeta({ userTeamId: 4, year: 2026, phase: 'regular', economy }), teams: [team], players });
  return { cache, team, payroll, playerCapProjection, staffPayroll };
}

afterEach(cleanup);

describe('Financials: player-cap authority, staff as operating expense', () => {
  it('Year +0..+3, player contracts and staff payroll match the authority to the cent', async () => {
    const { cache, team, payroll, playerCapProjection, staffPayroll } = buildLeague();
    expect(staffPayroll).toBe(11.6); // 4.1 + 2.3 + 3.3 + 1.9: aliases counted once
    const ctx = makeCtx(cache);
    await handleGetRoster({ teamId: 4 }, 'req', ctx);
    const roster = ctx.posts.find((p) => p.type === toUI.ROSTER_DATA).payload;
    expect(roster.playerCap.projection[0].capUsed).toBe(team.capUsed);
    expect(roster.playerCap.capHitByPlayerId['3']).toBe(1.2); // legacy shape, as capUsed charges it

    const actions = { getRoster: vi.fn(async () => ({ payload: roster })) };
    const league = { userTeamId: 4, week: 3, year: 2026, phase: 'regular', teams: [{ id: 4, name: 'Mixed Mustangs', wins: 1, losses: 1 }] };
    const { findByText, getByText } = render(<FinancialsView league={league} actions={actions} />);
    await findByText('Year +0');

    // $0.00 discrepancy: Year +0 is the authoritative player cap used.
    expect(getByText('Year +0').parentElement.textContent).toContain(fmt(payroll.totalPayroll));
    for (let offset = 0; offset < 4; offset += 1) {
      const card = getByText(`Year +${offset}`).parentElement.textContent;
      expect(card).toContain(fmt(playerCapProjection[offset].capUsed));
      expect(card).toContain(`${fmt(Math.max(playerCapProjection[offset].capRoom, 0))} projected room`);
    }
    // Staff payroll never inflates a projected year.
    const withStaff = fmt(playerCapProjection[1].capUsed + staffPayroll);
    expect(getByText('Year +1').parentElement.textContent).not.toContain(withStaff);
    // Player Contracts total is the authority's player payroll.
    expect(getByText(/Total cap hit:/).textContent).toContain(fmt(payroll.playerPayroll));
    // Staff payroll appears once, as an operating expense.
    expect(getByText('Staff payroll').parentElement.textContent).toContain(fmt(11.6));
  });

  it('a payload without the authority slice keeps the screen working', async () => {
    const { cache } = buildLeague();
    const ctx = makeCtx(cache);
    await handleGetRoster({ teamId: 4 }, 'req', ctx);
    const { playerCap, ...legacyPayload } = ctx.posts.find((p) => p.type === toUI.ROSTER_DATA).payload;
    expect(playerCap).toBeTruthy();
    const actions = { getRoster: vi.fn(async () => ({ payload: legacyPayload })) };
    const league = { userTeamId: 4, week: 3, year: 2026, phase: 'regular', teams: [{ id: 4, name: 'Mixed Mustangs' }] };
    const { findByText } = render(<FinancialsView league={league} actions={actions} />);
    expect(await findByText('Year +3')).toBeTruthy();
  });
});
