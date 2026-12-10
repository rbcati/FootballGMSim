/**
 * One cap authority (PR #1809 stage 1; PR A: NFL player cap).
 *
 * The worker's recalculateTeamCap charges active player cap hits + dead money
 * against the player salary cap. Staff payroll is a team operating expense and
 * is never charged. Every other cap reader must agree: the AI cap snapshot used
 * by roster repair and cap planning, AiLogic's own team cap writer, the
 * rollover's compliance check and the shared legality gate.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  const state = { teams: new Map(), players: new Map(), meta: { userTeamId: 0, year: 2029 } };
  const mockCache = {
    getMeta: () => state.meta,
    getTeam: (id) => state.teams.get(id),
    getAllTeams: () => [...state.teams.values()],
    getPlayersByTeam: (id) => [...state.players.values()].filter((p) => p.teamId === id),
    updateTeam: (id, patch) => { const t = state.teams.get(id); if (t) Object.assign(t, patch); },
  };
  return { state, mockCache };
});

vi.mock('../../src/db/cache.js', () => ({ cache: h.mockCache }));

import AiLogic from '../../src/core/ai-logic.js';
import { buildTeamCapSnapshot } from '../../src/core/contracts/contractObligations.js';
import { validateLeagueTeamLegality } from '../../src/core/teamValidation.js';

const contract = (baseAnnual) => ({ baseAnnual, signingBonus: 0, years: 2, yearsRemaining: 2, yearsTotal: 2 });

function seed({ players = 300, staff = 30, dead = 2, cap = 320 } = {}) {
  h.state.teams = new Map([[7, { id: 7, abbr: 'TST', capTotal: cap, deadCap: dead, staffPayroll: staff }]]);
  h.state.players = new Map();
  const per = players / 53;
  for (let i = 0; i < 53; i += 1) h.state.players.set(`p${i}`, { id: `p${i}`, teamId: 7, status: 'active', pos: 'WR', contract: contract(per) });
}

beforeEach(() => seed());

describe('cap authority: staff payroll is never player cap', () => {
  it('buildTeamCapSnapshot reports staff payroll but charges only player cap hits and dead money', () => {
    const team = h.state.teams.get(7);
    const snap = buildTeamCapSnapshot({ team, roster: h.mockCache.getPlayersByTeam(7), salaryCap: 320 });
    expect(snap.staffPayroll).toBe(30);
    expect(snap.totalCommitted).toBeCloseTo(300 + 2, 1);
    expect(snap.capRoom).toBeCloseTo(320 - 302, 1);
    expect(snap.isLegallyCompliant).toBe(true);
  });

  it('a team without staff payroll on record keeps the previous totals', () => {
    const snap = buildTeamCapSnapshot({ team: { deadCap: 2 }, roster: h.mockCache.getPlayersByTeam(7), salaryCap: 320 });
    expect(snap.staffPayroll).toBe(0);
    expect(snap.totalCommitted).toBeCloseTo(302, 1);
  });

  it('AiLogic.updateTeamCap writes the same capUsed/capRoom as the worker authority', () => {
    const result = AiLogic.updateTeamCap(7);
    const team = h.state.teams.get(7);
    expect(team.capUsed).toBeCloseTo(302, 1);
    expect(team.capRoom).toBeCloseTo(18, 1);
    expect(result.capRoom).toBeCloseTo(18, 1);
  });

  it('the shared legality gate is unchanged: player cap hits + dead money', () => {
    // The legality gate and every spending decision (AI snapshot, capRoom,
    // rollover) measure the same player cap: contracts + dead money.
    const team = h.state.teams.get(7);
    const { issues } = validateLeagueTeamLegality({ teams: [team], players: h.mockCache.getPlayersByTeam(7), phase: 'regular', hardCap: 320 });
    expect(issues.find((issue) => issue.code === 'cap_limit')).toBeUndefined();
    const over = validateLeagueTeamLegality({ teams: [team], players: h.mockCache.getPlayersByTeam(7), phase: 'regular', hardCap: 300 });
    expect(over.issues.find((issue) => issue.code === 'cap_limit')?.message).toMatch(/TST is over cap \(302\.0M \/ 300\.0M\)/);
  });

  it('staff payroll does not reduce a team\'s player-cap room', () => {
    seed({ players: 280, staff: 30, dead: 2, cap: 320 });
    const team = h.state.teams.get(7);
    expect(AiLogic.updateTeamCap(7).ok).toBe(true);
    expect(team.capRoom).toBeCloseTo(38, 0);
  });
});
