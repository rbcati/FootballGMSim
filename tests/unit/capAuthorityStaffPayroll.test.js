/**
 * One cap authority (PR #1809 stage 1).
 *
 * The worker's recalculateTeamCap charges active player cap hits + staff
 * payroll + dead money against the cap. Every other cap reader must agree:
 * the AI cap snapshot used by roster repair and cap planning, AiLogic's own
 * team cap writer and the rollover's compliance check. A reader that drops staff
 * payroll hands later spending decisions that payroll as phantom room.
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

describe('cap authority: staff payroll counts everywhere', () => {
  it('buildTeamCapSnapshot charges staff payroll with player cap hits and dead money', () => {
    const team = h.state.teams.get(7);
    const snap = buildTeamCapSnapshot({ team, roster: h.mockCache.getPlayersByTeam(7), salaryCap: 320 });
    expect(snap.staffPayroll).toBe(30);
    expect(snap.totalCommitted).toBeCloseTo(300 + 30 + 2, 1);
    expect(snap.capRoom).toBeCloseTo(320 - 332, 1);
    expect(snap.isLegallyCompliant).toBe(false);
  });

  it('a team without staff payroll on record keeps the previous totals', () => {
    const snap = buildTeamCapSnapshot({ team: { deadCap: 2 }, roster: h.mockCache.getPlayersByTeam(7), salaryCap: 320 });
    expect(snap.staffPayroll).toBe(0);
    expect(snap.totalCommitted).toBeCloseTo(302, 1);
  });

  it('AiLogic.updateTeamCap writes the same capUsed/capRoom as the worker authority', () => {
    const result = AiLogic.updateTeamCap(7);
    const team = h.state.teams.get(7);
    expect(team.capUsed).toBeCloseTo(332, 1);
    expect(team.capRoom).toBeCloseTo(-12, 1);
    expect(result.capRoom).toBeCloseTo(-12, 1);
  });

  it('the shared legality gate is unchanged: player cap hits + dead money', () => {
    // Deliberately not widened in this PR: league generation builds rosters up
    // to the cap without staff payroll, so charging staff here would make
    // brand-new leagues illegal. Spending decisions (AI snapshot, capRoom) and
    // the rollover use the full charges above.
    const team = h.state.teams.get(7);
    const { issues } = validateLeagueTeamLegality({ teams: [team], players: h.mockCache.getPlayersByTeam(7), phase: 'regular', hardCap: 320 });
    expect(issues.find((issue) => issue.code === 'cap_limit')).toBeUndefined();
    const over = validateLeagueTeamLegality({ teams: [team], players: h.mockCache.getPlayersByTeam(7), phase: 'regular', hardCap: 300 });
    expect(over.issues.find((issue) => issue.code === 'cap_limit')?.message).toMatch(/TST is over cap \(302\.0M \/ 300\.0M\)/);
  });

  it('a team under the cap including staff payroll has positive room', () => {
    seed({ players: 280, staff: 30, dead: 2, cap: 320 });
    const team = h.state.teams.get(7);
    expect(AiLogic.updateTeamCap(7).ok).toBe(true);
    expect(team.capRoom).toBeCloseTo(8, 0);
  });
});
