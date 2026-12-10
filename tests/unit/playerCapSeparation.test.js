/**
 * PR A — the NFL player salary cap is separate from staff operating expenses.
 *
 * Staff (coaching, scouting, training, front office) payroll is an operating
 * expense: it never enters capUsed, capRoom, affordability, projections or the
 * cap floor. It stays in the team's operating expenses, counted once per
 * canonical staff role however many alias keys point at the same member.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  const state = { teams: new Map(), players: new Map(), meta: { userTeamId: 99, year: 2026, phase: 'regular' } };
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
import { computeStaffPayroll, ensureTeamStaff, staffMemberSalary } from '../../src/core/staff-system.js';
import { CORE_STAFF_ROLES } from '../../src/core/staff/staffFoundation.js';
import {
  calculateContractCapHit,
  calculateTeamPayroll,
  normalizeContractDetails,
  projectTeamFinancials,
} from '../../src/core/contracts/realisticContracts.js';
import { buildTeamCapSnapshot, calculateTeamCapObligations, canTeamAffordContract } from '../../src/core/contracts/contractObligations.js';
import { getPlayerCapHit, validateLeagueTeamLegality } from '../../src/core/teamValidation.js';
import { generateSlottedRookieContract } from '../../src/core/contracts/rookieWageScale.js';
import { projectTeamPlayerCap, projectedCapRoomNextYearOf, playerCapHitForYear } from '../../src/core/contracts/playerCapProjection.js';
import { projectNextSeasonEconomy } from '../../src/core/economy.js';
import { getCapOutlookForRetention } from '../../src/core/retention/reSigning.js';

const member = (roleKey, annualSalary) => ({ roleKey, name: `${roleKey} person`, contract: { annualSalary, years: 3 }, annualSalary });
/** Worker-shaped roster: contracts normalized as recalculateTeamCap does. */
const authorityRoster = (players) => players.map((p) => ({ ...p, contract: normalizeContractDetails(p?.contract ?? {}, p) }));
const vet = (id, baseAnnual, signingBonus = 0, years = 3, yearsTotal = years) => ({
  id, teamId: 7, status: 'active', pos: 'WR', contract: { baseAnnual, signingBonus, years, yearsRemaining: years, yearsTotal },
});

// Distinct salaries per canonical role, so a double count is visible.
const ROLE_SALARY = {
  headCoach: 4.1, offCoordinator: 2.3, defCoordinator: 2.9, specialTeamsCoach: 1.7,
  scoutDirector: 3.3, headTrainer: 1.9, mentor: 1.3, analyticsDirector: 2.2,
};
const ROLE_TOTAL = 19.7;
function fullStaff() {
  const staff = Object.fromEntries(Object.entries(ROLE_SALARY).map(([k, v]) => [k, member(k, v)]));
  staff.leadScout = staff.scoutDirector;
  staff.proScout = staff.scoutDirector;
  staff.capAdvisor = staff.headTrainer;
  return staff;
}

describe('staff payroll: canonical roles, deduplicated', () => {
  it('the canonical role list is the codebase model (8 roles)', () => {
    expect(Object.keys(CORE_STAFF_ROLES)).toEqual([
      'headCoach', 'offCoordinator', 'defCoordinator', 'specialTeamsCoach',
      'scoutDirector', 'headTrainer', 'mentor', 'analyticsDirector',
    ]);
  });

  it('counts every canonical role exactly once', () => {
    const staff = fullStaff();
    expect(computeStaffPayroll(staff)).toBe(ROLE_TOTAL);
    for (const role of Object.keys(CORE_STAFF_ROLES)) {
      const without = { ...fullStaff(), [role]: null };
      if (role === 'scoutDirector') { without.leadScout = null; without.proScout = null; }
      if (role === 'headTrainer') without.capAdvisor = null;
      expect(computeStaffPayroll(without)).toBeCloseTo(ROLE_TOTAL - ROLE_SALARY[role], 6);
    }
  });

  it('aliases (leadScout, proScout, capAdvisor) never add payroll', () => {
    const staff = fullStaff();
    // The pre-PR-A reducer counted every key carrying roleKey: scout ×3, trainer ×2.
    const aliased = Object.keys(staff).reduce((s, k) => s + (staff[k]?.roleKey ? staffMemberSalary(staff[k]) : 0), 0);
    expect(aliased).toBeCloseTo(ROLE_TOTAL + 2 * 3.3 + 1.9, 6);
    expect(computeStaffPayroll(staff)).toBe(ROLE_TOTAL);
    // ensureTeamStaff's own alias wiring is honored the same way.
    const ensured = ensureTeamStaff({ id: 1, staff: { headCoach: member('headCoach', 4), scoutDirector: member('scoutDirector', 3) } }, { year: 2026 });
    expect(ensured.leadScout).toBe(ensured.scoutDirector);
    expect(computeStaffPayroll(ensured)).toBe(7);
  });

  it('a member object filling two canonical roles is paid once', () => {
    const shared = member('headCoach', 5);
    expect(computeStaffPayroll({ headCoach: shared, offCoordinator: shared, mentor: member('mentor', 1) })).toBe(6);
  });

  it('missing or malformed staff never errors, never NaN, never duplicates', () => {
    for (const bad of [undefined, null, 0, 'staff', [], [member('headCoach', 3)]]) expect(computeStaffPayroll(bad)).toBe(0);
    const messy = {
      headCoach: { roleKey: 'headCoach', contract: { annualSalary: 'abc' } },
      offCoordinator: { roleKey: 'offCoordinator', annualSalary: -4 },
      defCoordinator: { roleKey: 'defCoordinator', contract: { annualSalary: Number.NaN } },
      specialTeamsCoach: { roleKey: 'specialTeamsCoach', annualSalary: Infinity },
      scoutDirector: null,
      headTrainer: 'trainer',
      mentor: { roleKey: 'mentor', contract: null, annualSalary: '2.5' },
      analyticsDirector: { roleKey: 'analyticsDirector' },
      leadScout: null,
      capAdvisor: undefined,
      marketHistory: [{ roleKey: 'headCoach', annualSalary: 99 }],
    };
    const total = computeStaffPayroll(messy);
    expect(Number.isFinite(total)).toBe(true);
    expect(total).toBe(2.5);
    expect(JSON.stringify(messy.marketHistory)).toContain('99'); // never mutated
  });

  it('legacy staff keys normalize to their canonical role and are counted once', () => {
    const legacy = {
      headCoach: member('headCoach', 4),
      offCoord: member('offCoordinator', 2),
      defCoord: member('defCoordinator', 2.5),
      scout: member('scoutDirector', 1.5),
      physio: member('headTrainer', 1),
    };
    expect(computeStaffPayroll(legacy)).toBe(11);
    // A legacy copy beside its canonical role (ensureTeamStaff keeps both keys) is not paid twice.
    const ensured = ensureTeamStaff({ id: 3, staff: legacy }, { year: 2026 });
    expect(ensured.offCoordinator).toBeTruthy();
    expect(ensured.offCoord).toBeTruthy();
    expect(computeStaffPayroll(ensured)).toBe(11);
    // Reading never mutates the record.
    const before = JSON.stringify(legacy);
    computeStaffPayroll(legacy);
    expect(JSON.stringify(legacy)).toBe(before);
  });
});

describe('player cap authority excludes staff payroll', () => {
  const roster = authorityRoster([vet('a', 20, 6, 3, 3), vet('b', 8.25, 0, 2, 2), vet('c', 1.1, 0.4, 1, 2)]);

  it('staff payroll does not change capUsed, capRoom, overCap or the floor', () => {
    const base = { roster, deadCap: 3.5, capFloor: 40, capLimit: 60 };
    const none = calculateTeamPayroll({ ...base, staffPayroll: 0 });
    for (const staffPayroll of [1.5, 23.2, 30.7, 500]) {
      const withStaff = calculateTeamPayroll({ ...base, staffPayroll });
      expect(withStaff.totalPayroll).toBe(none.totalPayroll);
      expect(withStaff.capSpace).toBe(none.capSpace);
      expect(withStaff.overCap).toBe(none.overCap);
      expect(withStaff.belowFloor).toBe(none.belowFloor);
      expect(withStaff.playerPayroll).toBe(none.playerPayroll);
      expect(withStaff.staffPayroll).toBe(staffPayroll);
    }
  });

  it('player contracts, signing-bonus proration and dead cap still count exactly', () => {
    const p = calculateTeamPayroll({ roster, staffPayroll: 9, deadCap: 3.5, capLimit: 60 });
    // 20 + 6/3 = 22; 8.25; 1.1 + 0.4/2 = 1.3
    expect(p.playerPayroll).toBe(31.55);
    expect(p.totalPayroll).toBe(35.05);
    expect(p.capSpace).toBe(24.95);
    expect(calculateContractCapHit(roster[0].contract)).toBe(22);
    expect(calculateContractCapHit(roster[2].contract)).toBe(1.3);
  });

  it('PR #1820 scheduled rookie cap hits stay whole-dollar exact', () => {
    const rookie = { id: 'r1', contract: generateSlottedRookieContract(1) };
    const p = calculateTeamPayroll({ roster: authorityRoster([rookie, ...roster]), staffPayroll: 12, deadCap: 3.5, capLimit: 301.2 });
    expect(playerCapHitForYear(rookie, 0)).toBe(10.412836);
    expect(p.totalPayroll).toBe(Math.round((35.05 + 10.412836) * 1e6) / 1e6);
    expect(Math.round(p.totalPayroll * 1e6)).toBe(45_462_836);
  });

  it('the cap floor measures player obligations only', () => {
    const p = calculateTeamPayroll({ roster, staffPayroll: 400, deadCap: 3.5, capFloor: 210, capLimit: 301.2 });
    expect(p.belowFloor).toBe(true); // 35.05M of player cap, however large the staff bill
  });
});

describe('staff payroll stays an operating expense', () => {
  it('projectTeamFinancials charges staff once in expenses and net cash flow', () => {
    const args = { marketSize: 1, wins: 9, fanApproval: 60, payroll: 180, deadCap: 6, facilityLevels: {} };
    const noStaff = projectTeamFinancials({ ...args, staffPayroll: 0 });
    const staffed = projectTeamFinancials({ ...args, staffPayroll: 23.2 });
    expect(staffed.staffPayroll).toBe(23.2);
    expect(staffed.playerPayroll).toBe(174);
    expect(staffed.deadCap).toBe(6);
    expect(staffed.operatingExpenses).toBeCloseTo(noStaff.operatingExpenses + 23.2, 6);
    expect(staffed.netCashFlow).toBeCloseTo(noStaff.netCashFlow - 23.2, 6);
  });
});

describe('affordability uses the player cap only', () => {
  const team = { id: 7, capTotal: 100, deadCap: 4, staffPayroll: 60, deadMoneyNextYear: 0 };
  const players = [vet('a', 40, 0, 2, 2), vet('b', 30, 0, 2, 2)];

  it('FA / extension / trade cap snapshot ignores staff payroll', () => {
    const snap = buildTeamCapSnapshot({ team, roster: players, salaryCap: 100 });
    expect(snap.totalCommitted).toBe(74);
    expect(snap.capRoom).toBe(26);
    expect(snap.isLegallyCompliant).toBe(true);
    expect(snap.staffPayroll).toBe(60); // reported, not charged
    expect(buildTeamCapSnapshot({ team: { ...team, staffPayroll: 0 }, roster: players, salaryCap: 100 }).capRoom).toBe(26);
  });

  it('canTeamAffordContract and calculateTeamCapObligations ignore staff payroll', () => {
    const fits = canTeamAffordContract(team, players, { baseAnnual: 25, signingBonus: 0, years: 2, yearsTotal: 2 });
    expect(fits.ok).toBe(true);
    expect(fits.capRoom).toBe(1);
    expect(calculateTeamCapObligations(team, players).totalCapUsed).toBe(74);
  });

  it('AiLogic cap room, extension floor and updateTeamCap ignore staff payroll', () => {
    h.state.teams = new Map([[7, { ...team, staffPayroll: 0 }]]);
    h.state.players = new Map(players.map((p) => [p.id, { ...p }]));
    const roomNoStaff = AiLogic.authoritativeCapRoom(7);
    const extNoStaff = AiLogic.extensionKeepsRosterFloor(7, players[0], 20);
    AiLogic.updateTeamCap(7);
    const capNoStaff = { ...h.state.teams.get(7) };

    h.state.teams = new Map([[7, { ...team, staffPayroll: 250 }]]);
    expect(AiLogic.authoritativeCapRoom(7)).toBe(roomNoStaff);
    expect(AiLogic.extensionKeepsRosterFloor(7, players[0], 20)).toBe(extNoStaff);
    const result = AiLogic.updateTeamCap(7);
    const t = h.state.teams.get(7);
    expect(result.ok).toBe(true);
    expect(t.capUsed).toBe(capNoStaff.capUsed);
    expect(t.capRoom).toBe(capNoStaff.capRoom);
    expect(t.capUsed).toBe(74);
    expect(t.projectedCapRoomNextYear).toBe(capNoStaff.projectedCapRoomNextYear);
  });

  it('the legality gate and the cap authority charge legacy contract shapes the same', () => {
    // A legacy contract with no baseAnnual: the authority reads the player's own salary field.
    const legacy = { id: 'L', teamId: 7, status: 'active', baseAnnual: 1.2, contract: { years: 2, yearsTotal: 2, salary: 2.2, amount: 2.2 } };
    const authority = calculateTeamPayroll({ roster: authorityRoster([legacy]) }).playerPayroll;
    expect(getPlayerCapHit(legacy)).toBe(authority);
    expect(getPlayerCapHit(legacy)).toBe(1.2);
    const { issues } = validateLeagueTeamLegality({ teams: [{ id: 7, abbr: 'TST', deadCap: 0, staffPayroll: 999 }], players: [legacy], hardCap: 1.25 });
    expect(issues.find((i) => i.code === 'cap_limit')).toBeUndefined();
  });
});

describe('player-cap projection (Financials Year +0..+3, projectedCapRoomNextYear)', () => {
  const economy = { baseSalaryCap: 301.2, currentSalaryCap: 301.2, annualCapGrowthRate: 0.035 };
  const roster = [
    vet('v3', 12.5, 6, 3, 4), // 14 for 3 years
    vet('v1', 4.25, 1, 1, 2), // 4.75 this year only
    { id: 'r', contract: generateSlottedRookieContract(17) },
  ];

  it('Year +0 equals the cap authority exactly', () => {
    const projection = projectTeamPlayerCap({ roster, capLimit: 301.2, deadCap: 2.4, deadMoneyNextYear: 1.1, economy, season: 2026 });
    const payroll = calculateTeamPayroll({ roster: authorityRoster(roster), staffPayroll: 25, deadCap: 2.4, capLimit: 301.2 });
    expect(projection[0].capUsed).toBe(payroll.totalPayroll);
    expect(projection[0].capRoom).toBe(payroll.capSpace);
    expect(projection[0].playerCommitted).toBe(payroll.playerPayroll);
  });

  it('Year +1 adds cap growth, scheduled rookie salary and next-year dead money, and no staff', () => {
    const projection = projectTeamPlayerCap({ roster, capLimit: 301.2, deadCap: 2.4, deadMoneyNextYear: 1.1, economy, season: 2026 });
    const nextCap = projectNextSeasonEconomy(economy, 2027).currentSalaryCap;
    const rookieY1 = calculateContractCapHit(roster[2].contract, { yearOffset: 1 });
    expect(nextCap).toBe(311.74);
    expect(rookieY1).toBe(4.988382);
    expect(projection[1].salaryCap).toBe(nextCap);
    expect(projection[1].deadCap).toBe(1.1);
    expect(projection[1].capUsed).toBe(Math.round((14 + 1.1 + rookieY1) * 1e6) / 1e6);
    expect(projection[1].capRoom).toBe(Math.round((nextCap - 15.1 - rookieY1) * 1e6) / 1e6);
    expect(projectedCapRoomNextYearOf(projection)).toBe(projection[1].capRoom);
    // Differs from this year's room because next year's obligations differ.
    expect(projection[1].capRoom).not.toBe(projection[0].capRoom);
    // Year +2 / +3: dead money is gone; the veteran runs out after Year +2.
    expect(projection[2].deadCap).toBe(0);
    expect(projection[3].playerCommitted).toBe(calculateContractCapHit(roster[2].contract, { yearOffset: 3 }));
  });

  it('getCapOutlookForRetention reads the projection, not this year\'s room', () => {
    expect(getCapOutlookForRetention({ capRoom: 50, projectedCapRoomNextYear: 80.5 }).projectedCapRoomNextYear).toBe(80.5);
    expect(getCapOutlookForRetention({ capRoom: 50, projectedCapRoomNextYear: null }).projectedCapRoomNextYear).toBe(50);
    expect(getCapOutlookForRetention({ capRoom: 50 }).projectedCapRoomNextYear).toBe(50);
  });
});

describe('mixed-roster fixture reconciles independently', () => {
  it('veterans + rookie scale + bonuses + dead cap + aliased staff', () => {
    const staff = fullStaff(); // 19.7 real, 29.6 under the old alias count
    const players = [
      vet('qb', 35, 15, 3, 5),      // 35 + 3      = 38
      vet('wr', 18.4, 0, 2, 2),     // 18.4
      vet('ol', 9.99, 3, 1, 4),     // 9.99 + 0.75 = 10.74
      { id: 'flat', teamId: 7, status: 'active', baseAnnual: 0.95, years: 1, yearsTotal: 1 }, // legacy flat shape 0.95
      { id: 'rk1', teamId: 7, status: 'active', contract: generateSlottedRookieContract(1) },   // 10.412836
      { id: 'rk17', teamId: 7, status: 'active', contract: generateSlottedRookieContract(17) }, // 3.990706
    ];
    const deadCap = 4.6;
    const capLimit = 301.2;
    // Independent arithmetic: veterans in cents, rookies in whole dollars.
    const veteranCents = 38 + 18.4 + 10.74 + 0.95; // 68.09
    const rookieDollars = 10_412_836 + 3_990_706;   // 14,403,542
    const expectedPlayerPayroll = (Math.round(veteranCents * 100) * 10_000 + rookieDollars) / 1e6;
    const expectedCapUsed = (Math.round((veteranCents + deadCap) * 100) * 10_000 + rookieDollars) / 1e6;
    const expectedCapRoom = (Math.round((capLimit - veteranCents - deadCap) * 100) * 10_000 - rookieDollars) / 1e6;

    const staffPayroll = computeStaffPayroll(staff);
    expect(staffPayroll).toBe(19.7);
    const payroll = calculateTeamPayroll({ roster: authorityRoster(players), staffPayroll, deadCap, capFloor: 210, capLimit });
    expect(payroll.playerPayroll).toBeCloseTo(expectedPlayerPayroll, 9);
    expect(payroll.totalPayroll).toBeCloseTo(expectedCapUsed, 9);
    expect(payroll.capSpace).toBeCloseTo(expectedCapRoom, 9);
    expect(Math.round(payroll.totalPayroll * 1e6)).toBe(Math.round(expectedCapUsed * 1e6));
    expect(payroll.staffPayroll).toBe(19.7);
    expect(payroll.belowFloor).toBe(true);

    const projection = projectTeamPlayerCap({ roster: players, capLimit, deadCap, deadMoneyNextYear: 0, season: 2026 });
    expect(projection[0].capUsed).toBe(payroll.totalPayroll);

    // Legality gate measures the same player cap.
    const legality = validateLeagueTeamLegality({ teams: [{ id: 7, abbr: 'MIX', deadCap, staffPayroll }], players, hardCap: expectedCapUsed + 0.001 });
    expect(legality.issues.find((i) => i.code === 'cap_limit')).toBeUndefined();

    // Operating expenses include the deduplicated staff payroll exactly once.
    const fin = projectTeamFinancials({ payroll: payroll.totalPayroll, staffPayroll, deadCap });
    expect(fin.staffPayroll).toBe(19.7);
    expect(fin.operatingExpenses).toBeCloseTo(payroll.totalPayroll + 19.7 + fin.facilities, 2);
  });
});
