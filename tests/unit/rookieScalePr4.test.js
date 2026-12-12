/**
 * PR 4 — rookie scale: pure-function coverage.
 *
 * Precision (whole dollars for rookie amounts, veteran payroll bit-identical),
 * Article 7 vs Article 13 separation, the 25% Increase Rule and its exact
 * minimum-only exception, the non-clamping contract-year index, the rookie
 * cap reserve, dead cap on a rookie release, league-year helpers, the
 * ROOKIE_LOCKOUT phase matrix and the six UDFA signing scenarios.
 */
import { describe, expect, it } from 'vitest';
import {
  computeRookieCapReserve,
  estimateModeledRookieCommitments,
  getRookieScaleConfig,
  getUndraftedRookieReservationDollars,
  isMinimumOnlyRookieContract,
  projectRookieSlotCost,
  validateRookieIncreaseRule,
} from '../../src/core/contracts/rookieScaleConfig.js';
import { generateSlottedRookieContract } from '../../src/core/contracts/rookieWageScale.js';
import {
  calculateContractCapHit,
  calculateTeamPayroll,
  normalizeContractDetails,
} from '../../src/core/contracts/realisticContracts.js';
import {
  getContractSchedule,
  getContractYearIndex,
  getContractYearNonProratedSalary,
  stripRookieSchedule,
} from '../../src/core/contracts/contractYears.js';
import { buildTeamCapSnapshot, calculateReleaseDeadCap } from '../../src/core/contracts/contractObligations.js';
import { planContractExpiry } from '../../src/core/contracts/contractExpiry.js';
import { getMinimumSalaryDollars } from '../../src/core/contracts/minimumSalary.js';
import { getContractStartLeagueYear, getDraftLeagueYear, getSeasonLeagueYear } from '../../src/core/contracts/leagueYear.js';
import {
  LEAGUE_PHASES,
  ROOKIE_UNLOCK_PHASES,
  buildUdfaContract,
  describeRookieLockout,
  getRookieLockoutDetail,
  getRookieRenegotiationEligibility,
  isRookieRenegotiationLocked,
  normalizeLockoutPhase,
  resolveFreeAgentSigning,
} from '../../src/core/contracts/rookieContractRules.js';
import { canRestructure } from '../../src/core/contracts/restructureEngine.js';
import { isContractRestructureEligible } from '../../src/core/contracts/restructure.js';
import { shouldAIExtendPlayer } from '../../src/core/contracts/aiExtensionEngine.js';
import { teamCanAffordRookie } from '../../src/core/draft/draftTradeEngine.js';

const CONFIG_2026 = getRookieScaleConfig({ draftLeagueYear: 2026, economy: { currentSalaryCap: 301.2 } });
const sum = (a) => a.reduce((t, v) => t + v, 0);

// ── Precision ────────────────────────────────────────────────────────────────

describe('Pick #1 whole-dollar precision', () => {
  const p1 = projectRookieSlotCost({ overallPick: 1, config: CONFIG_2026 });

  it('reproduces the $57,270,598 anchor exactly', () => {
    expect(p1.dollars.totalContractValue).toBe(57_270_598);
    expect(p1.dollars.signingBonus).toBe(38_111_344);
    expect(p1.dollars.signingBonus).toBe(4 * 9_527_836);
    expect(p1.dollars.rookieSalaryByYear).toEqual([10_412_836, 13_016_045, 15_619_254, 18_222_463]);
    expect(p1.dollars.rookieSalaryByYear[1] - p1.dollars.rookieSalaryByYear[0]).toBe(2_603_209);
    expect(p1.capHitCurrentYear).toBe(10.412836);
  });

  it('calculateContractCapHit on the signed contract agrees with the projection in every year (no $0.01M truncation)', () => {
    const contract = generateSlottedRookieContract(1, { draftLeagueYear: 2026, economy: { currentSalaryCap: 301.2 } });
    expect(calculateContractCapHit(contract)).toBe(10.412836);
    for (let y = 0; y < 4; y += 1) expect(calculateContractCapHit(contract, { yearOffset: y })).toBe(p1.capHitByYear[y]);
    expect(calculateContractCapHit(normalizeContractDetails(contract))).toBe(10.412836);
  });

  it('team payroll keeps rookie dollars exact and veteran cents unchanged', () => {
    const vet = { contract: { baseAnnual: 3.333, signingBonus: 1, years: 3, yearsTotal: 3 } };
    const rookie = { contract: generateSlottedRookieContract(1, 2026) };
    const payroll = calculateTeamPayroll({ roster: [vet, rookie], staffPayroll: 1.234, deadCap: 0.5, capLimit: 301.2 });
    const vetHit = Math.round((3.333 + 1 / 3) * 100) / 100; // legacy veteran hit (cents)
    // Staff payroll (1.234) is reported but is not player cap (PR A).
    expect(payroll.staffPayroll).toBe(1.234);
    const legacy = Math.round((vetHit + 0.5) * 100) / 100;
    expect(payroll.totalPayroll).toBe(Math.round((legacy + 10.412836) * 1e6) / 1e6);
    expect(payroll.capSpace).toBe(Math.round((Math.round((301.2 - (vetHit + 0.5)) * 100) / 100 - 10.412836) * 1e6) / 1e6);
  });
});

describe('veteran-only payroll is bit-identical to the pre-PR formula', () => {
  // Verbatim copy of calculateTeamPayroll at origin/main c1442348.
  const legacyPayroll = ({ roster = [], staffPayroll = 0, deadCap = 0, capFloor = 0, capLimit = 0 }) => {
    const n = (v, f = 0) => (Number.isFinite(Number(v)) ? Number(v) : f);
    const playerPayroll = roster.reduce((s, p) => s + calculateContractCapHit(p?.contract ?? p, { includeLikelyIncentives: true }), 0);
    // PR A: staff payroll is an operating expense, no longer player cap.
    const totalPayroll = playerPayroll + Math.max(0, n(deadCap, 0));
    return {
      playerPayroll: Math.round(playerPayroll * 100) / 100,
      staffPayroll: Math.max(0, n(staffPayroll, 0)),
      deadCap: Math.max(0, n(deadCap, 0)),
      totalPayroll: Math.round(totalPayroll * 100) / 100,
      overCap: capLimit > 0 ? totalPayroll > capLimit : false,
      belowFloor: capFloor > 0 ? totalPayroll < capFloor : false,
      capSpace: capLimit > 0 ? Math.round((capLimit - totalPayroll) * 100) / 100 : 0,
    };
  };

  it('matches on 300 seeded random veteran rosters', () => {
    let seed = 1234567;
    const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
    for (let t = 0; t < 300; t += 1) {
      const roster = Array.from({ length: 53 }, () => {
        const yearsTotal = 1 + Math.floor(rnd() * 5);
        return { contract: { baseAnnual: Math.round(rnd() * 30000) / 1000, signingBonus: Math.round(rnd() * 10000) / 1000, years: 1 + Math.floor(rnd() * yearsTotal), yearsTotal } };
      });
      const args = { roster, staffPayroll: Math.round(rnd() * 3000) / 1000, deadCap: Math.round(rnd() * 5000) / 1000, capFloor: 210, capLimit: 255 + rnd() * 60 };
      expect(calculateTeamPayroll(args)).toEqual(legacyPayroll(args));
    }
  });
});

// ── Article 7 vs Article 13 ─────────────────────────────────────────────────

describe('Article 7 rookie-pool accounting stays separate from Article 13 cap accounting', () => {
  it('an NLTBE incentive counts in Rookie Salary but not in the cap hit; an LTBE one counts in both', () => {
    const nltbe = projectRookieSlotCost({ overallPick: 1, config: CONFIG_2026, incentives: [{ amount: 0.5, capTreatment: 'unlikely' }] });
    expect(nltbe.yearOneRookieSalary).toBe(10.912836);
    expect(nltbe.capHitCurrentYear).toBe(10.412836);
    const ltbe = projectRookieSlotCost({ overallPick: 1, config: CONFIG_2026, incentives: [{ amount: 0.5, capTreatment: 'likely' }] });
    expect(ltbe.yearOneRookieSalary).toBe(10.912836);
    expect(ltbe.capHitCurrentYear).toBe(10.912836);
  });

  it('modeled commitments use Article 7 amounts, list their exclusions, and differ from the Article 13 reserve under NLTBE pay', () => {
    const picks = [{ id: 'a', overall: 1, round: 1, teamId: 3 }, { id: 'b', overall: 40, round: 2, teamId: 3 }];
    const est = estimateModeledRookieCommitments({ draftLeagueYear: 2026, picks, config: CONFIG_2026 });
    expect(est.excludes).toEqual(expect.arrayContaining(['yopiems_101pct_floor', 'rookie_pool_bank_and_interest', 'official_formula_allotments', 'undrafted_rookie_reservation']));
    expect(est.provenance).toBe('game_model_calibrated');
    const reserve = computeRookieCapReserve({ teamId: 3, picks, draftSeason: 2025, config: CONFIG_2026 });
    const y1 = sum(picks.map((pk) => projectRookieSlotCost({ overallPick: pk.overall, round: pk.round, config: CONFIG_2026 }).dollars.yearOneRookieSalary));
    expect(Math.round(est.leagueYearOneModeled * 1e6)).toBe(y1);
    expect(reserve.reserveCurrentYear).toBe(Math.round(y1) / 1e6); // no incentives: the two agree
  });

  it('marks the Year-One Formula Allotment as modeled, not official', () => {
    const p = projectRookieSlotCost({ overallPick: 16, config: CONFIG_2026 });
    expect(p.yearOneFormulaAllotment).toMatchObject({ official: false, category: 'game_model_calibrated' });
  });
});

// ── 25% Increase Rule ───────────────────────────────────────────────────────

describe('Article 7 25% Increase Rule on R_y', () => {
  it('accepts linear 25%-of-R1 increases and rejects the compounded 1.00 / 1.25 / 1.5625 / 1.9531 schedule', () => {
    expect(validateRookieIncreaseRule([1, 1.25, 1.5, 1.75], 1).valid).toBe(true);
    const compounded = validateRookieIncreaseRule([1, 1.25, 1.5625, 1.9531], 1);
    expect(compounded.valid).toBe(false);
    expect(compounded.violations.map((v) => v.year)).toEqual([3, 4]);
  });

  it('every modeled pick 1–300 satisfies the rule on its full Rookie Salary', () => {
    for (let pick = 1; pick <= 300; pick += 1) {
      const p = projectRookieSlotCost({ overallPick: pick, config: CONFIG_2026 });
      expect(p.increaseRule.valid, `pick ${pick}`).toBe(true);
    }
  });

  it('applies the minimum-salary exception only to a true minimum-only contract', () => {
    const mins = [0, 1, 2, 3].map((y) => getMinimumSalaryDollars(2026 + y, y) / 1e6);
    const base = { signingBonus: 0, incentives: [], otherNonParagraph5ByYear: [0, 0, 0, 0], paragraph5ByYear: mins, startLeagueYear: 2026 };
    expect(isMinimumOnlyRookieContract(base)).toBe(true);
    expect(isMinimumOnlyRookieContract({ ...base, signingBonus: 0.01 })).toBe(false);
    expect(isMinimumOnlyRookieContract({ ...base, incentives: [{ amount: 0.05, capTreatment: 'unlikely' }] })).toBe(false);
    expect(isMinimumOnlyRookieContract({ ...base, otherNonParagraph5ByYear: [0, 0.1, 0, 0] })).toBe(false);
    expect(isMinimumOnlyRookieContract({ ...base, paragraph5ByYear: [mins[0] + 0.000001, ...mins.slice(1)] })).toBe(false);
    // Only that exception lets a violating schedule pass.
    const steep = [0.885, 1.5, 2.5, 3.5];
    expect(validateRookieIncreaseRule(steep, 0.885).valid).toBe(false);
    expect(validateRookieIncreaseRule(steep, 0.885, { isMinimumOnly: true })).toMatchObject({ valid: true, exceptionApplied: true });
  });
});

// ── Contract-year index and schedules ───────────────────────────────────────

describe('non-clamping contract-year index and per-year schedule', () => {
  it('reports invalid indexes instead of clamping', () => {
    expect(getContractYearIndex({ years: 3, yearsTotal: 4 })).toMatchObject({ valid: true, index: 1 });
    expect(getContractYearIndex({ years: 5, yearsTotal: 4 })).toMatchObject({ valid: false, reason: 'years_out_of_range' });
    expect(getContractYearIndex({ years: 1.5, yearsTotal: 4 })).toMatchObject({ valid: false });
    expect(getContractYearIndex({ yearsTotal: 4 })).toMatchObject({ valid: false, reason: 'missing_years' });
  });

  it('unscheduled contracts return baseAnnual for 0 <= yearOffset < years, null after', () => {
    const vet = { baseAnnual: 7.5, signingBonus: 3, years: 2, yearsTotal: 5 };
    expect(getContractYearNonProratedSalary(vet, 0)).toBe(7.5);
    expect(getContractYearNonProratedSalary(vet, 1)).toBe(7.5);
    expect(getContractYearNonProratedSalary(vet, 2)).toBeNull();
    expect(calculateContractCapHit(vet, { yearOffset: 1 })).toBe(calculateContractCapHit(vet));
    expect(calculateContractCapHit(vet, { yearOffset: 2 })).toBeNull();
  });

  it('invalid schedules keep the current year and return null for future years', () => {
    const bad = { ...generateSlottedRookieContract(5, 2026), nonProratedSalaryByYear: [0.885, 1.05, 1.165] };
    expect(getContractSchedule(bad)).toMatchObject({ status: 'invalid', reason: 'length_mismatch' });
    expect(getContractYearNonProratedSalary(bad, 0)).toBe(bad.baseAnnual);
    expect(getContractYearNonProratedSalary(bad, 1)).toBeNull();
    expect(calculateContractCapHit(bad, { yearOffset: 1 })).toBeNull();
    // Expiry reports it and leaves baseAnnual alone.
    const plan = planContractExpiry([{ id: 9, teamId: 1, status: 'active', contract: bad }]);
    expect(plan.scheduleIssues).toEqual([{ playerId: 9, teamId: 1, reason: 'length_mismatch' }]);
    expect(plan.decrements[0].contract.baseAnnual).toBe(bad.baseAnnual);
  });

  it('expiry moves a rookie to next year\'s pay and flags the change; veteran rows keep their shape', () => {
    const rookie = generateSlottedRookieContract(1, 2026);
    const vet = { baseAnnual: 4, signingBonus: 0, years: 2, yearsTotal: 2 };
    const plan = planContractExpiry([
      { id: 1, teamId: 4, status: 'active', contract: rookie },
      { id: 2, teamId: 4, status: 'active', contract: vet },
    ]);
    expect(plan.decrements[0]).toMatchObject({ playerId: 1, teamId: 4, baseAnnualChanged: true, contract: { years: 3, baseAnnual: 3.488209 } });
    expect(plan.decrements[1]).toEqual({ playerId: 2, contract: { ...vet, years: 1 } });
    expect(plan).not.toHaveProperty('scheduleIssues');
    expect(calculateContractCapHit(plan.decrements[0].contract)).toBe(13.016045);
  });

  it('stripRookieSchedule removes the schedule and nulls rookieContractType', () => {
    const stripped = stripRookieSchedule(generateSlottedRookieContract(1, 2026));
    expect(stripped.nonProratedSalaryByYear).toBeUndefined();
    expect(stripped.bonusProrationYears).toBeUndefined();
    expect(stripped.rookieContractType).toBeNull();
    const vet = { baseAnnual: 2, years: 1, yearsTotal: 1 };
    expect(stripRookieSchedule(vet)).toBe(vet);
  });

  it('release dead cap uses the 4-year proration window', () => {
    const contract = generateSlottedRookieContract(1, 2026);
    expect(calculateReleaseDeadCap({ contract })).toMatchObject({ yearlyProration: 9.527836, total: 38.111344 });
    const year2 = planContractExpiry([{ id: 1, teamId: 4, status: 'active', contract }]).decrements[0].contract;
    expect(calculateReleaseDeadCap({ contract: year2 }).total).toBe(28.583508);
  });
});

// ── Reserve and affordability ───────────────────────────────────────────────

describe('rookie cap reserve and draft affordability', () => {
  const picks = [
    { id: 'p1', overall: 1, round: 1, teamId: 7 },
    { id: 'p2', overall: 33, round: 2, teamId: 7, playerId: 'used' },
    { id: 'p3', overall: 64, round: 2, teamId: 8 },
  ];

  it('reserves only unused picks the team owns, with no unsignedHolds, separate from capUsed', () => {
    const r = computeRookieCapReserve({ teamId: 7, picks, draftSeason: 2025, config: CONFIG_2026 });
    expect(r).toMatchObject({ accountingModel: 'full_roster', reserveCurrentYear: 10.412836, excludedExecutedPickIds: ['p2'] });
    expect(r).not.toHaveProperty('unsignedHolds');
    const snap = buildTeamCapSnapshot({ team: { capTotal: 301.2 }, roster: [], salaryCap: 301.2 });
    expect(snap.rosterCap).toBe(0);
    expect(() => computeRookieCapReserve({ teamId: 8, picks: [{ id: 'x', round: 1, teamId: 8 }], config: CONFIG_2026 })).toThrow(RangeError);
  });

  it('teamCanAffordRookie compares the Year-1 cap hit and fails closed', () => {
    expect(teamCanAffordRookie({ capRoom: 10.412836 }, 1, { config: CONFIG_2026 })).toBe(true);
    expect(teamCanAffordRookie({ capRoom: 10.412835 }, 1, { config: CONFIG_2026 })).toBe(false);
    expect(teamCanAffordRookie({ capRoom: 50 }, 0)).toBe(false);
    expect(teamCanAffordRookie({ capRoom: 50 }, null)).toBe(false);
    expect(teamCanAffordRookie({ capRoom: Number.NaN }, 5)).toBe(false);
  });
});

describe('league-year helpers', () => {
  it('map engine state to League Years', () => {
    expect(getSeasonLeagueYear({ year: 2025 })).toBe(2025);
    expect(getDraftLeagueYear({ year: 2025, phase: 'draft' })).toBe(2026);
    expect(getContractStartLeagueYear({ year: 2025, phase: 'free_agency' })).toBe(2026);
    expect(getContractStartLeagueYear({ year: 2026, phase: 'preseason' })).toBe(2026);
    expect(getContractStartLeagueYear({ year: 2026, phase: 'regular' })).toBe(2026);
    expect(getDraftLeagueYear({})).toBeNull();
  });

  it('cap index is currentSalaryCap / 301.2', () => {
    expect(getRookieScaleConfig({ draftLeagueYear: 2027, economy: { currentSalaryCap: 311.74 } }).capIndex).toBeCloseTo(311.74 / 301.2, 12);
  });
});

// ── ROOKIE_LOCKOUT ──────────────────────────────────────────────────────────

describe('ROOKIE_LOCKOUT over the full phase enum', () => {
  const at = (type, yearsTotal, index) => ({
    contract: { ...(type === 'drafted' ? generateSlottedRookieContract(10, 2026) : buildUdfaContract({ startLeagueYear: 2026 })), years: yearsTotal - index, yearsRemaining: yearsTotal - index },
  });
  // The legacy 'offseason' phase is the re-signing window in older saves and
  // is read as 'offseason_resign' (PR D).
  const UNLOCK = new Set(['playoffs', 'offseason_resign', 'offseason']);

  it('drafted contracts: locked before index 2, index 2 unlocks only in playoffs/offseason_resign, index 3 unlocked', () => {
    for (const phase of LEAGUE_PHASES) {
      expect(getRookieLockoutDetail(at('drafted', 4, 0), { phase }).locked, `d0 ${phase}`).toBe(true);
      expect(getRookieLockoutDetail(at('drafted', 4, 1), { phase }).locked, `d1 ${phase}`).toBe(true);
      expect(getRookieLockoutDetail(at('drafted', 4, 2), { phase }).locked, `d2 ${phase}`).toBe(!UNLOCK.has(phase));
      expect(getRookieLockoutDetail(at('drafted', 4, 3), { phase }).locked, `d3 ${phase}`).toBe(false);
    }
  });

  it('undrafted contracts: index 1 unlocks only in playoffs/offseason_resign', () => {
    for (const phase of LEAGUE_PHASES) {
      expect(getRookieLockoutDetail(at('undrafted', 3, 0), { phase }).locked, `u0 ${phase}`).toBe(true);
      expect(getRookieLockoutDetail(at('undrafted', 3, 1), { phase }).locked, `u1 ${phase}`).toBe(!UNLOCK.has(phase));
      expect(getRookieLockoutDetail(at('undrafted', 3, 2), { phase }).locked, `u2 ${phase}`).toBe(false);
    }
  });

  it('fails closed on unknown phase, unknown type and invalid index; veterans are never locked', () => {
    expect(getRookieLockoutDetail(at('drafted', 4, 3), { phase: 'progression_complete' })).toMatchObject({ locked: true, reason: 'unknown_phase' });
    expect(getRookieLockoutDetail(at('drafted', 4, 3), {})).toMatchObject({ locked: true, reason: 'unknown_phase' });
    expect(getRookieLockoutDetail({ contract: { ...at('drafted', 4, 3).contract, rookieContractType: 'mystery' } }, { phase: 'offseason_resign' }).locked).toBe(true);
    expect(getRookieLockoutDetail({ contract: { ...at('drafted', 4, 0).contract, years: 9 } }, { phase: 'offseason_resign' }).reason).toMatch(/^invalid_year_index/);
    expect(getRookieLockoutDetail({ contract: { baseAnnual: 5, years: 1, yearsTotal: 3 } }, { phase: 'regular' }).locked).toBe(false);
  });

  it('every eligibility helper honours the lockout', () => {
    const rookie = { ...at('drafted', 4, 0), age: 30, accruedSeasons: 6, ovr: 90 };
    const team = { capRoom: 50, deadCapItems: [] };
    expect(canRestructure(rookie, team, { phase: 'regular' })).toMatchObject({ eligible: false, code: 'ROOKIE_LOCKOUT' });
    expect(canRestructure(rookie, team)).toMatchObject({ eligible: false, code: 'ROOKIE_LOCKOUT' });
    expect(isContractRestructureEligible(rookie, { currentSeason: 2026, phase: 'regular' })).toBe(false);
    const finalYear = { ...at('drafted', 4, 3), age: 25, ovr: 90 };
    expect(shouldAIExtendPlayer({ id: 1 }, finalYear, 'contender', 50)).toBe(false); // no phase → locked
    expect(shouldAIExtendPlayer({ id: 1 }, finalYear, 'contender', 50, { phase: 'offseason_resign' })).toBe(true);
  });
});

// ── UDFA signings ───────────────────────────────────────────────────────────

describe('UDFA status: the six signing scenarios', () => {
  const meta = { year: 2026, phase: 'preseason', economy: { currentSalaryCap: 301.2 } };
  const offer = { baseAnnual: 2.5, signingBonus: 1, years: 2, yearsTotal: 2 };
  const reservation = getUndraftedRookieReservationDollars({ economy: meta.economy }).amount;

  it('1. unsigned UDFA → 3-year UDFA contract at the minimums, flips to signed', () => {
    const r = resolveFreeAgentSigning({ udfaStatus: 'unsigned' }, offer, { meta });
    expect(r.treatment).toBe('udfa_initial');
    expect(r.playerPatch).toEqual({ udfaStatus: 'signed' });
    expect(r.contract).toMatchObject({ years: 3, yearsTotal: 3, bonusProrationYears: 3, rookieContractType: 'undrafted' });
    expect(r.contract.nonProratedSalaryByYear).toEqual([0, 1, 2].map((y) => getMinimumSalaryDollars(2026 + y, y) / 1e6));
  });

  it('2. the UDFA bonus is limited to the indexed reservation and a whole-dollar multiple of 3', () => {
    const r = resolveFreeAgentSigning({ udfaStatus: 'unsigned' }, offer, { meta });
    const bonus = Math.round(r.contract.signingBonus * 1e6);
    expect(bonus).toBe(Math.floor(reservation / 3) * 3);
    expect(reservation).toBe(Math.round(160_000 * 301.2 / 182.5));
    const small = resolveFreeAgentSigning({ udfaStatus: 'unsigned' }, { ...offer, signingBonus: 0.1 }, { meta });
    expect(Math.round(small.contract.signingBonus * 1e6)).toBe(99_999);
    expect(calculateContractCapHit(small.contract)).toBe(0.918333);
  });

  it('3. a signed UDFA re-signing gets veteran treatment', () => {
    const prior = buildUdfaContract({ startLeagueYear: 2026 });
    const r = resolveFreeAgentSigning({ udfaStatus: 'signed', contract: prior }, offer, { meta });
    expect(r).toMatchObject({ treatment: 'veteran', playerPatch: {} });
    expect(r.contract).toBe(offer);
  });

  it('4. a missing udfaStatus (legacy undraftedFreeAgent save) fails closed to veteran treatment', () => {
    const r = resolveFreeAgentSigning({ undraftedFreeAgent: true }, offer, { meta });
    expect(r.treatment).toBe('veteran');
    expect(r.contract).toBe(offer);
  });

  it('5. an unknown udfaStatus fails closed to veteran treatment', () => {
    expect(resolveFreeAgentSigning({ udfaStatus: 'pending' }, offer, { meta }).treatment).toBe('veteran');
    expect(resolveFreeAgentSigning({ udfaStatus: null }, offer, { meta }).treatment).toBe('veteran');
  });

  it('6. a veteran signing whose offer carries rookie fields clears rookieContractType to null', () => {
    const r = resolveFreeAgentSigning({}, { ...generateSlottedRookieContract(3, 2026), baseAnnual: 6 }, { meta });
    expect(r.treatment).toBe('veteran');
    expect(r.contract.rookieContractType).toBeNull();
    expect(r.contract.nonProratedSalaryByYear).toBeUndefined();
    expect(getContractSchedule(r.contract).status).toBe('unscheduled');
  });

  it('UDFA start league year follows the phase (offseason signings start next League Year)', () => {
    const r = resolveFreeAgentSigning({ udfaStatus: 'unsigned' }, offer, { meta: { ...meta, year: 2025, phase: 'free_agency' } });
    expect(r.contract.baseAnnual).toBe(getMinimumSalaryDollars(2026, 0) / 1e6);
  });
});

describe('cap-hit display precision', () => {
  it('shows scheduled rookie hits to 3 decimals and everyone else to 1, without changing the stored value', async () => {
    const { capHitDisplayDigits, playerCurrentCapHit } = await import('../../src/ui/utils/contractFormatting.js');
    const rookie = { contract: generateSlottedRookieContract(1, 2026) };
    expect(capHitDisplayDigits(rookie)).toBe(3);
    expect(playerCurrentCapHit(rookie).toFixed(capHitDisplayDigits(rookie))).toBe('10.413');
    expect(playerCurrentCapHit(rookie)).toBe(10.412836);
    expect(capHitDisplayDigits({ contract: { baseAnnual: 5, years: 2, yearsTotal: 2 } })).toBe(1);
  });
});

// ── PR D: lockout phase normalization, eligibility view, index stability ────

describe('PR D: rookie lockout phase normalization and eligibility', () => {
  const at = (type, yearsTotal, index, extra = {}) => ({
    name: 'Rook',
    contract: {
      ...(type === 'drafted' ? generateSlottedRookieContract(10, 2026) : buildUdfaContract({ startLeagueYear: 2026 })),
      years: yearsTotal - index,
      yearsRemaining: yearsTotal - index,
      ...extra,
    },
  });

  it('ROOKIE_UNLOCK_PHASES stays explicit; only the legacy offseason phase is normalized', () => {
    expect(ROOKIE_UNLOCK_PHASES).toEqual(['playoffs', 'offseason_resign']);
    expect(normalizeLockoutPhase('offseason')).toBe('offseason_resign');
    for (const phase of LEAGUE_PHASES.filter((p) => p !== 'offseason')) expect(normalizeLockoutPhase(phase)).toBe(phase);
    expect(normalizeLockoutPhase(undefined)).toBeUndefined();
    expect(normalizeLockoutPhase('progression_complete')).toBe('progression_complete');
  });

  it("legacy 'offseason' unlocks drafted index 2 and UDFA index 1 exactly like 'offseason_resign'", () => {
    for (const [type, total, idx] of [['drafted', 4, 2], ['undrafted', 3, 1]]) {
      const legacy = getRookieLockoutDetail(at(type, total, idx), { phase: 'offseason' });
      const resign = getRookieLockoutDetail(at(type, total, idx), { phase: 'offseason_resign' });
      expect(legacy).toEqual(resign);
      expect(legacy).toMatchObject({ locked: false, reason: 'unlocked', index: idx });
    }
    // Earlier years stay locked in the legacy window.
    expect(getRookieLockoutDetail(at('drafted', 4, 1), { phase: 'offseason' }).reason).toBe('before_unlock_season');
    expect(getRookieLockoutDetail(at('undrafted', 3, 0), { phase: 'offseason' }).reason).toBe('before_unlock_season');
  });

  it('fifth-year option flags never change the lockout, and the lockout never changes the flags', () => {
    for (const phase of LEAGUE_PHASES) {
      for (let idx = 0; idx < 4; idx += 1) {
        const plain = at('drafted', 4, idx);
        const eligibleOpt = at('drafted', 4, idx, { fifthYearOptionEligible: true, fifthYearOptionExercised: false });
        const exercised = at('drafted', 4, idx, { fifthYearOptionEligible: true, fifthYearOptionExercised: true });
        const noOpt = at('drafted', 4, idx, { fifthYearOptionEligible: false });
        const base = getRookieLockoutDetail(plain, { phase });
        for (const variant of [eligibleOpt, exercised, noOpt]) expect(getRookieLockoutDetail(variant, { phase })).toEqual(base);
        const before = JSON.stringify(exercised.contract);
        getRookieRenegotiationEligibility(exercised, { phase });
        expect(JSON.stringify(exercised.contract)).toBe(before);
      }
    }
    // Drafted Round-1 contracts keep their option eligibility; UDFA deals never have it.
    expect(generateSlottedRookieContract(10, 2026).fifthYearOptionEligible).toBe(true);
    expect(buildUdfaContract({ startLeagueYear: 2026 }).fifthYearOptionEligible).toBe(false);
  });

  it('getRookieRenegotiationEligibility mirrors the lockout detail and message', () => {
    const locked = getRookieRenegotiationEligibility(at('drafted', 4, 1), { phase: 'regular' });
    expect(locked).toMatchObject({ canExtend: false, canRestructure: false, locked: true });
    expect(locked.detail).toEqual(getRookieLockoutDetail(at('drafted', 4, 1), { phase: 'regular' }));
    expect(locked.message).toBe(describeRookieLockout(locked.detail, 'Rook'));
    expect(locked.message).toMatch(/third regular season/);

    const open = getRookieRenegotiationEligibility(at('undrafted', 3, 1), { phase: 'offseason' });
    expect(open).toMatchObject({ canExtend: true, canRestructure: true, locked: false, message: null });

    const vet = getRookieRenegotiationEligibility({ contract: { baseAnnual: 5, years: 1, yearsTotal: 3 } }, { phase: 'regular' });
    expect(vet).toMatchObject({ canExtend: true, canRestructure: true, locked: false });
    expect(vet.detail.reason).toBe('not_rookie_contract');
    // "Not blocked by the lockout" is not cap/salary eligibility: canRestructure() still refuses a 1-year deal.
    expect(canRestructure({ contract: { baseAnnual: 5, years: 1, yearsTotal: 3 } }, { capRoom: 50 }, { phase: 'regular' }).eligible).toBe(false);
  });

  it('legacy pre-PR4 rookies (no rookieContractType) stay unlocked; missing phase still fails closed for typed rookies', () => {
    const legacy = { contract: { baseAnnual: 1, years: 4, yearsTotal: 4, rookieScale: true } };
    for (const phase of LEAGUE_PHASES) expect(isRookieRenegotiationLocked(legacy, { phase })).toBe(false);
    expect(getRookieLockoutDetail(at('drafted', 4, 3), {})).toMatchObject({ locked: true, reason: 'unknown_phase' });
  });

  it('contract-year index is stable across offseason_resign → free_agency → draft_combine → draft → preseason without an expiry; one expiry moves it once', () => {
    const rookie = { id: 'r1', teamId: 1, status: 'active', ...at('drafted', 4, 2) };
    const indexes = ['offseason_resign', 'free_agency', 'draft_combine', 'draft', 'preseason', 'regular']
      .map((phase) => getRookieLockoutDetail(rookie, { phase }).index);
    expect(new Set(indexes)).toEqual(new Set([2]));
    expect(getContractYearIndex(rookie.contract)).toMatchObject({ valid: true, index: 2 });

    const plan = planContractExpiry([rookie]);
    expect(plan.decrements).toHaveLength(1);
    const after = { ...rookie, contract: plan.decrements[0].contract };
    expect(getContractYearIndex(after.contract).index).toBe(3);
    for (const phase of ['free_agency', 'draft_combine', 'draft', 'preseason', 'regular']) {
      expect(isRookieRenegotiationLocked(after, { phase }), phase).toBe(false);
    }
  });

  it('a recommitted decision with no new contract would freeze the index (why the management handler rejects it)', () => {
    const rookie = { id: 'r2', teamId: 1, status: 'active', extensionDecision: 'extended', ...at('drafted', 4, 2) };
    const plan = planContractExpiry([rookie]);
    expect(plan.retained).toEqual(['r2']);
    expect(plan.decrements).toHaveLength(0);
    // Left at index 2, the next regular season re-locks him.
    expect(isRookieRenegotiationLocked(rookie, { phase: 'regular' })).toBe(true);
  });
});

// buildRosterView's `roster` slice is posted inside STATE_UPDATE, whose delta
// serializer drops unknown top-level fields, so it cannot be observed through
// a worker reply (the teams[].roster path is covered end to end in the worker
// test). This sentinel pins that the roster view also computes the lockout
// from the RAW contract, not the clamped normalizeContractDetails copy.
describe('PR D: buildRosterView computes rookieLockout from the raw contract', () => {
  it('wraps normalizeContractDetails with withRookieLockout(…, p, meta)', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync(new URL('../../src/worker/worker.js', import.meta.url), 'utf8');
    const start = src.indexOf('function buildRosterView(');
    const body = src.slice(start, src.indexOf('\nfunction ', start + 1));
    expect(body).toContain('withRookieLockout(normalizeContractDetails(p.contract ?? {}, p), p, meta)');
    const helper = src.slice(src.indexOf('function withRookieLockout('), src.indexOf('function buildViewState('));
    expect(helper).toContain('getRookieLockoutDetail(rawPlayer, { phase: meta?.phase })');
  });
});
