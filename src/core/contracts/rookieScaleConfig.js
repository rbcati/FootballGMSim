/**
 * rookieScaleConfig.js — the rookie wage scale (PR 4).
 *
 * Three accounting concepts are kept separate throughout:
 *
 *   1. League-wide rookie pool (CBA Article 7). The real pool is computed from
 *      the Year-One Rookie Compensation Pool, the YOPIEMS floor, the Rookie
 *      Pool Bank and interest, and official per-club Formula Allotments. None
 *      of that is modeled here. estimateModeledRookieCommitments only SUMS the
 *      modeled pick costs and says so (provenance + excludes[]).
 *   2. Club rookie allocation consumption (Article 7): what one club's picks
 *      consume of a modeled allocation — clubYearOneAllocationConsumption /
 *      clubTotalAllocationConsumption on each projection.
 *   3. Salary-cap accounting (Article 13): capHitCurrentYear / capHitByYear,
 *      computed from the contract the pick signs, and the projected rookie cap
 *      reserve (computeRookieCapReserve), a pending commitment that never
 *      enters capUsed.
 *
 * All money is computed in whole dollars and converted to engine $M units
 * (dollars / 1e6) only at the edge, so nothing is truncated.
 *
 * Provenance categories (every figure carries one):
 *   official_cba                 CBA text (Article 26 minimum table 2021–2030).
 *   signed_contract              an individually reported signed 2026 contract.
 *   candidate_calibration_input  a reported 2026 slot value not independently
 *                                verified against a signed deal.
 *   game_model_calibrated        derived by this model from the anchors above.
 *   game_model_assumption        a modeling rule with no CBA or market source.
 *   market_assumption            market convention (guarantees); configurable.
 *
 * Nothing here is an official NFL/NFLPA Formula Allotment: the 2026 official
 * allotment schedule is not public.
 */

import { getMinimumSalaryDollars, MINIMUM_SALARY_PROVENANCE } from './minimumSalary.js';
import { dollarsToM, roundToDollarM } from './capPrecision.js';

export { getMinimumSalary, getMinimumSalaryDollars } from './minimumSalary.js';

/** League year of the calibration data. */
export const CALIBRATION_LEAGUE_YEAR = 2026;
/** Official 2026 salary cap ($M) — the denominator of the cap index. */
export const CALIBRATION_SALARY_CAP = 301.2;
/** Official 2021 salary cap ($M), base year of the Undrafted Rookie Reservation. */
export const RESERVATION_BASE_SALARY_CAP_2021 = 182.5;
/** Per-club Undrafted Rookie Reservation in 2021 (dollars, CBA Article 7). */
export const UNDRAFTED_ROOKIE_RESERVATION_2021 = 160_000;

export const DRAFTED_ROOKIE_YEARS = 4;
export const DRAFTED_BONUS_PRORATION_YEARS = 4;
export const UNDRAFTED_ROOKIE_YEARS = 3;

/**
 * 2026 calibration anchors: four-year contract totals in whole dollars,
 * indexed by overall pick. Calibrated strictly to post-draft signed contracts
 * and the finalized scale; pre-draft estimates are excluded (below).
 */
export const ROOKIE_SCALE_ANCHORS_2026 = Object.freeze([
  { pick: 1, total: 57_270_598, signingBonus: 38_111_344, category: 'signed_contract', source: 'Fernando Mendoza, Raiders — CBS Sports / ESPN, Jul 2026' },
  { pick: 5, total: 47_831_000, signingBonus: 31_246_000, category: 'signed_contract', source: 'Arvell Reese, Giants — CBS Sports / Giants.com, May 2026 (reported to $1K)' },
  { pick: 10, total: 30_958_000, signingBonus: 18_975_000, category: 'signed_contract', source: 'Francis Mauigoa, Giants (via CIN) — CBS Sports / Giants.com, May 2026 (reported to $1K)' },
  { pick: 16, total: 22_345_000, category: 'candidate_calibration_input', source: '2026 slot value (not independently verified)' },
  { pick: 32, total: 16_783_950, category: 'candidate_calibration_input', source: 'Spotrac 2026 rookie scale (not independently verified)' },
  { pick: 33, total: 13_377_000, signingBonus: 6_189_000, category: 'signed_contract', source: "De'Zhaun Stribling, 49ers — PlayerProfiler, May 8 2026 (reported to $1K)" },
  { pick: 45, total: 11_175_000, category: 'candidate_calibration_input', source: '2026 slot value (not independently verified)' },
  { pick: 64, total: 7_880_000, category: 'signed_contract', source: 'Bud Clark, Seahawks — KPRC2 / PFR, May 13 2026 (reported to $1K)' },
  { pick: 77, total: 7_096_000, category: 'candidate_calibration_input', source: '2026 slot value (not independently verified)' },
  { pick: 93, total: 6_793_000, category: 'candidate_calibration_input', source: '2026 slot value (not independently verified)' },
  { pick: 107, total: 5_620_000, category: 'candidate_calibration_input', source: '2026 slot value (not independently verified)' },
  { pick: 177, total: 4_759_000, category: 'candidate_calibration_input', source: '2026 slot value (not independently verified)' },
  { pick: 199, total: 4_658_000, category: 'candidate_calibration_input', source: '2026 slot value (not independently verified)' },
  { pick: 220, total: 4_556_000, category: 'candidate_calibration_input', source: '2026 slot value (not independently verified)' },
  { pick: 257, total: 4_502_600, signingBonus: 122_600, category: 'signed_contract', source: 'Red Murdock (Mr. Irrelevant), Broncos — NBC Sports / SI, May 2026' },
]);

/** Pre-draft estimates deliberately NOT used for calibration. */
export const EXCLUDED_PRE_DRAFT_ESTIMATES_2026 = Object.freeze([
  { pick: 1, total: 54_566_000, category: 'pre_draft_spotrac_estimate', note: 'April 2026 pre-draft estimate; superseded by the signed $57.271M deal' },
  { pick: 33, total: 12_937_000, category: 'pre_draft_spotrac_estimate', note: 'April 2026 pre-draft estimate' },
  { pick: 64, total: 7_723_000, category: 'pre_draft_spotrac_estimate', note: 'April 2026 pre-draft estimate' },
]);

/**
 * Market guarantee curves. These are market conventions, NOT CBA rules, and
 * are configurable.
 */
export const DEFAULT_MARKET_GUARANTEES = Object.freeze({
  source: 'market_assumption',
  round1: { fullyGuaranteed: true },
  // Round 2 tapers from roundTwoStartPct (first pick of the round) to
  // roundTwoEndPct (last pick); the end point is anchored to the reported
  // 69.4% guarantee on pick #64 (Bud Clark, signed 2026).
  round2: { startPct: 0.9, endPct: 0.694 },
  // Rounds 3–7 and compensatory picks: the signing bonus is guaranteed.
  later: { signingBonusOnly: true },
});

function finitePositive(value) {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? num : null;
}

/**
 * Rookie-scale configuration for one draft.
 * The dollar index is economy.currentSalaryCap / $301.2M (the cap in force
 * when the draft is held), so custom-cap leagues scale proportionally. The
 * engine's post-draft cap rollover (e.g. $301.2M → $311.74M at the first
 * handleStartNewSeason) is pre-existing behavior outside PR 4.
 */
export function getRookieScaleConfig({ draftLeagueYear = CALIBRATION_LEAGUE_YEAR, economy = null, marketGuarantees = DEFAULT_MARKET_GUARANTEES } = {}) {
  const year = Number(draftLeagueYear);
  if (!Number.isInteger(year)) throw new RangeError(`getRookieScaleConfig: draftLeagueYear must be an integer (got ${draftLeagueYear})`);
  const cap = finitePositive(economy?.currentSalaryCap) ?? CALIBRATION_SALARY_CAP;
  const capIndex = cap / CALIBRATION_SALARY_CAP;
  return {
    draftLeagueYear: year,
    salaryCapAtSigning: cap,
    capIndex,
    capIndexProvenance: 'game_model_assumption',
    poolGrowthModel: 'cap_indexed_stateless',
    poolGrowthNote: 'Slot totals scale with economy.currentSalaryCap / $301.2M. This is a game model, not CBA Article 7 §2 (no Baseline/Minimum Year-One Pool Increase recursion, YOPIEMS floor, or Rookie Pool Bank/interest).',
    anchors: ROOKIE_SCALE_ANCHORS_2026,
    marketGuarantees,
    minimumSalaryProvenance: MINIMUM_SALARY_PROVENANCE,
  };
}

/** Round number for a pick: the slot's own round when known, else from the overall number. */
function resolveRound(overallPick, round) {
  const r = Number(round);
  if (Number.isInteger(r) && r >= 1) return r;
  return Math.min(7, Math.ceil(overallPick / 32));
}

const MINIMUMS_2026 = [885_000, 1_050_000, 1_165_000, 1_280_000];
const MINIMUM_SUM_2026 = 4_380_000;

/** Natural round of a real-draft overall pick number (used for anchors only). */
function naturalRound(pick) {
  return Math.min(7, Math.ceil(pick / 32));
}

/** Year-One Rookie Salary (2026 dollars, unrounded) implied by a four-year total under a regime. */
function yearOneFromTotal(total, regime) {
  return regime === 'escalating' ? total / 5.5 : MINIMUMS_2026[0] + (total - MINIMUM_SUM_2026) / 4;
}

/** Four-year 2026 total implied by a Year-One Rookie Salary under a regime. */
function totalFromYearOne(yearOne, regime) {
  return regime === 'escalating' ? yearOne * 5.5 : (yearOne - MINIMUMS_2026[0]) * 4 + MINIMUM_SUM_2026;
}

function anchorRegime(anchor) {
  return naturalRound(anchor.pick) <= 3 ? 'escalating' : 'minimum_base';
}

/**
 * Modeled 2026 four-year total (whole dollars) for a pick signing under
 * `regime`. The Year-One Rookie Salary is interpolated log-linearly between
 * neighbouring anchors (each anchor's own regime gives its R1), then turned
 * into a total for the pick's regime. Anchors are reproduced exactly; Year-1
 * cost stays monotonic across the Round 3/4 regime switch, where the total
 * drops as it does on the real scale. Beyond the last anchor (#257) the #257
 * value is a modeled floor (game_model_calibrated), not a CBA allocation.
 */
export function getModeledSlotTotal2026(overallPick, regime = naturalRound(overallPick) <= 3 ? 'escalating' : 'minimum_base') {
  const anchors = ROOKIE_SCALE_ANCHORS_2026;
  const last = anchors[anchors.length - 1];
  const exactAnchor = anchors.find((a) => a.pick === overallPick);
  if (exactAnchor && anchorRegime(exactAnchor) === regime) {
    return { total: exactAnchor.total, provenance: { category: exactAnchor.category, source: exactAnchor.source, anchors: [exactAnchor.pick] } };
  }
  if (overallPick >= last.pick) {
    const yearOne = yearOneFromTotal(last.total, anchorRegime(last));
    return {
      total: Math.round(totalFromYearOne(yearOne, regime)),
      provenance: { category: 'game_model_calibrated', source: `Modeled floor: pick #${last.pick} value applied at or beyond the calibrated range`, anchors: [last.pick] },
    };
  }
  for (let i = 0; i < anchors.length - 1; i += 1) {
    const a = anchors[i];
    const b = anchors[i + 1];
    if (overallPick >= a.pick && overallPick <= b.pick) {
      const ya = yearOneFromTotal(a.total, anchorRegime(a));
      const yb = yearOneFromTotal(b.total, anchorRegime(b));
      const t = (overallPick - a.pick) / (b.pick - a.pick);
      const yearOne = ya * Math.pow(yb / ya, t);
      return {
        total: Math.round(totalFromYearOne(yearOne, regime)),
        provenance: { category: 'game_model_calibrated', source: `Year-One Rookie Salary interpolated between picks #${a.pick} and #${b.pick}`, anchors: [a.pick, b.pick] },
      };
    }
  }
  throw new RangeError(`getModeledSlotTotal2026: pick ${overallPick} is outside the calibrated table`);
}

function sum(values) {
  return values.reduce((acc, v) => acc + v, 0);
}

/**
 * Escalating schedule (Rounds 1–3): Year-One Rookie Salary R1 = total / 5.5,
 * annual increases Δ = floor(R1 / 4) (the maximum linear increase the 25%
 * rule allows), Year-1 non-prorated pay at the Article 26 minimum, the rest
 * of Year 1 delivered as signing-bonus proration. Returns null when the
 * schedule would put any year below its minimum (then the minimum-base
 * schedule is used instead).
 */
function buildEscalatingSchedule(total, startLeagueYear, years) {
  const r1 = Math.round(total / 5.5);
  const delta = Math.floor(r1 / 4);
  const minimums = Array.from({ length: years }, (_, y) => getMinimumSalaryDollars(startLeagueYear + y, y));
  const proration = r1 - minimums[0];
  if (proration < 0) return null;
  const rookieSalary = Array.from({ length: years }, (_, y) => r1 + y * delta);
  const nonProrated = rookieSalary.map((r) => r - proration);
  if (nonProrated.some((np, y) => np < minimums[y])) return null;
  return {
    regime: 'escalating',
    signingBonus: proration * years,
    proration,
    minimums,
    // Paragraph 5 salary is modeled at the Article 26 minimum (matches the
    // reported Mendoza structure); the excess non-prorated pay stands in for
    // the training-camp roster bonuses, which are folded into
    // nonProratedSalaryByYear (roster-bonus separation is deferred).
    paragraph5: minimums.slice(),
    nonProrated,
    rookieSalary,
  };
}

/**
 * Minimum-base schedule (Rounds 4–7 and compensatory picks): every year's
 * Paragraph 5 salary is the Article 26 minimum and the slot's value above the
 * minimums is a signing bonus (a multiple of the proration years, so each
 * year's proration is a whole dollar).
 */
function buildMinimumBaseSchedule(total, startLeagueYear, years) {
  const minimums = Array.from({ length: years }, (_, y) => getMinimumSalaryDollars(startLeagueYear + y, y));
  const minimumSum = sum(minimums);
  const signingBonus = Math.max(0, Math.floor((total - minimumSum) / years) * years);
  const proration = signingBonus / years;
  return {
    regime: 'minimum_base',
    signingBonus,
    proration,
    minimums,
    paragraph5: minimums.slice(),
    nonProrated: minimums.slice(),
    rookieSalary: minimums.map((m) => m + proration),
  };
}

function marketGuaranteedDollars({ round, isCompensatory, overallPick, totalCompensation, signingBonus, roundStartPick, roundEndPick, marketGuarantees }) {
  const g = marketGuarantees ?? DEFAULT_MARKET_GUARANTEES;
  if (!isCompensatory && round === 1 && g.round1?.fullyGuaranteed) return totalCompensation;
  if (!isCompensatory && round === 2 && g.round2) {
    const span = Math.max(1, roundEndPick - roundStartPick);
    const t = Math.min(1, Math.max(0, (overallPick - roundStartPick) / span));
    const pct = g.round2.startPct + (g.round2.endPct - g.round2.startPct) * t;
    return Math.max(signingBonus, Math.round(totalCompensation * pct));
  }
  return signingBonus;
}

/**
 * Single source of truth for a drafted rookie's slot cost.
 *
 * @param {object} args
 * @param {number} args.overallPick      1-based overall pick (any league-supplied pick, comp picks included)
 * @param {number} [args.round]          the slot's round (from the draft order); derived when omitted
 * @param {boolean} [args.isCompensatory]
 * @param {number} [args.draftLeagueYear] league year of the rookies' first contract year
 * @param {object} [args.config]         getRookieScaleConfig(...)
 * @param {object[]} [args.incentives]   [{ amount ($M per year), capTreatment: 'likely'|'unlikely' }]
 */
export function projectRookieSlotCost({ overallPick, round = null, isCompensatory = false, draftLeagueYear = null, config = null, incentives = [] } = {}) {
  const pick = Number(overallPick);
  if (!Number.isInteger(pick) || pick < 1) {
    throw new RangeError(`projectRookieSlotCost: overallPick must be a positive integer (got ${overallPick})`);
  }
  const cfg = config ?? getRookieScaleConfig({ draftLeagueYear: draftLeagueYear ?? CALIBRATION_LEAGUE_YEAR });
  const startLeagueYear = cfg.draftLeagueYear;
  const resolvedRound = resolveRound(pick, round);
  const comp = !!isCompensatory;
  const years = DRAFTED_ROOKIE_YEARS;

  // Rounds 1–3 sign escalating schedules; Rounds 4–7 and compensatory picks
  // sign minimum-base schedules. An escalating schedule that would dip below
  // a year's Article 26 minimum falls back to the minimum-base schedule.
  const wantEscalating = !comp && resolvedRound <= 3;
  let slot = getModeledSlotTotal2026(pick, wantEscalating ? 'escalating' : 'minimum_base');
  let schedule = wantEscalating ? buildEscalatingSchedule(Math.round(slot.total * cfg.capIndex), startLeagueYear, years) : null;
  if (!schedule) {
    slot = getModeledSlotTotal2026(pick, 'minimum_base');
    schedule = buildMinimumBaseSchedule(Math.round(slot.total * cfg.capIndex), startLeagueYear, years);
  }

  const incentiveRows = Array.isArray(incentives) ? incentives : [];
  const likelyIncentiveDollars = Math.round(sum(incentiveRows.filter((i) => i?.capTreatment !== 'unlikely').map((i) => Number(i?.amount) || 0)) * 1e6);
  const allIncentiveDollars = Math.round(sum(incentiveRows.map((i) => Number(i?.amount) || 0)) * 1e6);

  const prorated = Array.from({ length: years }, (_, y) => (y < DRAFTED_BONUS_PRORATION_YEARS ? schedule.proration : 0));
  // Article 7 Rookie Salary: Paragraph 5 + deferred roster bonus (folded into
  // non-prorated pay) + bonus proration + qualifying earnable compensation
  // (modeled as every incentive, LTBE and NLTBE).
  const rookieSalary = schedule.nonProrated.map((np, y) => np + prorated[y] + allIncentiveDollars);
  // Article 13 cap hit: non-prorated pay + proration + LTBE incentives only.
  const capHit = schedule.nonProrated.map((np, y) => np + prorated[y] + likelyIncentiveDollars);
  const totalCompensation = sum(schedule.nonProrated) + schedule.signingBonus;

  const roundStartPick = (resolvedRound - 1) * 32 + 1;
  const roundEndPick = resolvedRound * 32;
  const guaranteed = marketGuaranteedDollars({
    round: resolvedRound,
    isCompensatory: comp,
    overallPick: pick,
    totalCompensation,
    signingBonus: schedule.signingBonus,
    roundStartPick,
    roundEndPick,
    marketGuarantees: cfg.marketGuarantees,
  });

  const minimumOnly = isMinimumOnlyRookieContract({
    signingBonus: schedule.signingBonus,
    incentives: incentiveRows,
    otherNonParagraph5ByYear: schedule.nonProrated.map((np, y) => np - schedule.paragraph5[y]),
    paragraph5ByYear: schedule.paragraph5.map(dollarsToM),
    startLeagueYear,
  });
  const increaseRule = validateRookieIncreaseRule(rookieSalary.map(dollarsToM), dollarsToM(rookieSalary[0]), { isMinimumOnly: minimumOnly });

  const dollars = {
    signingBonus: schedule.signingBonus,
    paragraph5ByYear: schedule.paragraph5,
    nonProratedSalaryByYear: schedule.nonProrated,
    rosterBonusDeferredByYear: schedule.nonProrated.map((np, y) => np - schedule.paragraph5[y]),
    proratedBonusByYear: prorated,
    article26MinimumByYear: schedule.minimums,
    guaranteedMoney: guaranteed,
    yearOneRookieSalary: rookieSalary[0],
    rookieSalaryByYear: rookieSalary,
    totalRookieCompensation: sum(rookieSalary),
    totalContractValue: totalCompensation,
    capHitByYear: capHit,
    capHitCurrentYear: capHit[0],
  };

  return {
    overallPick: pick,
    round: resolvedRound,
    isCompensatory: comp,
    draftLeagueYear: startLeagueYear,
    regime: schedule.regime,
    yearsTotal: years,
    bonusProrationYears: DRAFTED_BONUS_PRORATION_YEARS,
    allotmentProvenance: slot.provenance,
    guaranteeSource: 'market_assumption',
    rosterBonusModeling: 'combined_deferred',

    // Contract components ($M)
    signingBonus: dollarsToM(dollars.signingBonus),
    paragraph5ByYear: dollars.paragraph5ByYear.map(dollarsToM),
    article26MinimumByYear: dollars.article26MinimumByYear.map(dollarsToM),
    nonProratedSalaryByYear: dollars.nonProratedSalaryByYear.map(dollarsToM),
    rosterBonusDeferredByYear: dollars.rosterBonusDeferredByYear.map(dollarsToM),
    proratedBonusByYear: dollars.proratedBonusByYear.map(dollarsToM),
    guaranteedMoney: dollarsToM(dollars.guaranteedMoney),
    totalContractValue: dollarsToM(dollars.totalContractValue),

    // Article 7 rookie-pool accounting ($M, modeled)
    yearOneFormulaAllotment: {
      amount: dollarsToM(dollars.yearOneRookieSalary),
      category: 'game_model_calibrated',
      official: false,
      note: 'Modeled slot allotment derived from the calibration anchors; not an official NFL/NFLPA Formula Allotment.',
    },
    yearOneRookieSalary: dollarsToM(dollars.yearOneRookieSalary),
    rookieSalaryByYear: dollars.rookieSalaryByYear.map(dollarsToM),
    totalRookieCompensation: dollarsToM(dollars.totalRookieCompensation),
    clubYearOneAllocationConsumption: dollarsToM(dollars.yearOneRookieSalary),
    clubTotalAllocationConsumption: dollarsToM(dollars.totalRookieCompensation),
    increaseRule,

    // Article 13 salary-cap accounting ($M)
    capHitCurrentYear: dollarsToM(dollars.capHitCurrentYear),
    capHitByYear: dollars.capHitByYear.map(dollarsToM),

    dollars,
  };
}

/**
 * CBA Article 7 §3(e) 25% Increase Rule on the full annual Rookie Salary:
 * for y = 2..n, R_y − R_{y−1} <= 0.25 × R_1 (linear increases capped at 25% of
 * the Year-One Rookie Salary — not compounded year over year).
 * The minimum-salary exception applies only when `isMinimumOnly` is true
 * (see isMinimumOnlyRookieContract for the exact predicate).
 *
 * @param {number[]} rookieSalaryByYear  annual Rookie Salary ($M)
 * @param {number}   yearOneRookieSalary R_1 ($M)
 */
export function validateRookieIncreaseRule(rookieSalaryByYear, yearOneRookieSalary, { isMinimumOnly = false } = {}) {
  if (!Array.isArray(rookieSalaryByYear) || rookieSalaryByYear.length === 0
    || rookieSalaryByYear.some((v) => typeof v !== 'number' || !Number.isFinite(v))
    || typeof yearOneRookieSalary !== 'number' || !Number.isFinite(yearOneRookieSalary) || yearOneRookieSalary <= 0) {
    return { valid: false, exceptionApplied: false, reason: 'malformed_input', violations: [], checks: [] };
  }
  const salaries = rookieSalaryByYear.map((v) => Math.round(v * 1e6));
  const r1 = Math.round(yearOneRookieSalary * 1e6);
  const checks = [];
  const violations = [];
  for (let y = 1; y < salaries.length; y += 1) {
    const increase = salaries[y] - salaries[y - 1];
    // increase <= 0.25 × R1, compared exactly in integers: 4 × increase <= R1.
    const ok = 4 * increase <= r1;
    const row = { year: y + 1, increase: increase / 1e6, limit: r1 / 4 / 1e6, ok };
    checks.push(row);
    if (!ok) violations.push(row);
  }
  if (isMinimumOnly) return { valid: true, exceptionApplied: true, reason: 'minimum_salary_exception', violations, checks };
  return { valid: violations.length === 0, exceptionApplied: false, reason: violations.length ? 'increase_exceeds_25pct_of_year_one' : 'ok', violations, checks };
}

/**
 * Exact predicate for the Article 7 §3(e) minimum-salary exception. A zero
 * signing bonus is NOT enough: the contract must also have no incentives
 * (LTBE or NLTBE), no other non-Paragraph-5 compensation, and every year's
 * Paragraph 5 salary exactly equal to the applicable Article 26 minimum
 * (league year startLeagueYear + y, y credited seasons).
 *
 * @param {object} args
 * @param {number}   args.signingBonus               $M (or dollars — only zero matters)
 * @param {object[]} [args.incentives]
 * @param {number[]} [args.otherNonParagraph5ByYear] roster/option/other bonuses per year
 * @param {number[]} args.paragraph5ByYear           $M
 * @param {number}   args.startLeagueYear
 */
export function isMinimumOnlyRookieContract({ signingBonus, incentives = [], otherNonParagraph5ByYear = [], paragraph5ByYear, startLeagueYear } = {}) {
  if (Number(signingBonus) !== 0) return false;
  if (!Array.isArray(incentives) || incentives.some((i) => Number(i?.amount) !== 0)) return false;
  if (!Array.isArray(otherNonParagraph5ByYear) || otherNonParagraph5ByYear.some((v) => Number(v) !== 0)) return false;
  if (!Array.isArray(paragraph5ByYear) || paragraph5ByYear.length === 0) return false;
  if (!Number.isInteger(Number(startLeagueYear))) return false;
  return paragraph5ByYear.every((p5, y) => Math.round(Number(p5) * 1e6) === getMinimumSalaryDollars(Number(startLeagueYear) + y, y));
}

function pickIdOf(pick) {
  return pick?.inventoryPickId ?? pick?.id ?? pick?.pickId ?? null;
}

function pickOwnerOf(pick) {
  return pick?.teamId ?? pick?.currentOwner ?? null;
}

/**
 * Projected Article 13 cap reserve for a team's unused upcoming-draft picks.
 * A pending commitment: it must never be added to capUsed. When a pick is
 * used (playerId set) it leaves the reserve, and the signed rookie's identical
 * cap hit enters capUsed — so the two always reconcile.
 *
 * @returns {{ teamId, draftSeason, accountingModel: 'full_roster', reserveCurrentYear,
 *             reserveByPick: { pickId, round, projectedOverall, projectedCapHitY1 }[],
 *             excludedExecutedPickIds }}
 */
export function computeRookieCapReserve({ teamId, picks = [], draftSeason, projectedOverallByPickId = {}, config = null } = {}) {
  const cfg = config ?? getRookieScaleConfig({ draftLeagueYear: CALIBRATION_LEAGUE_YEAR });
  const reserveByPick = [];
  const excludedExecutedPickIds = [];
  let reserveDollars = 0;
  for (const pick of Array.isArray(picks) ? picks : []) {
    if (String(pickOwnerOf(pick)) !== String(teamId)) continue;
    const pickId = pickIdOf(pick);
    if (pick?.playerId != null) {
      excludedExecutedPickIds.push(pickId);
      continue;
    }
    const projectedOverall = Number(projectedOverallByPickId?.[pickId] ?? pick?.overall);
    if (!Number.isInteger(projectedOverall) || projectedOverall < 1) {
      throw new RangeError(`computeRookieCapReserve: pick ${pickId} has no projected overall position`);
    }
    const projection = projectRookieSlotCost({
      overallPick: projectedOverall,
      round: pick?.round,
      isCompensatory: !!pick?.isCompensatory,
      config: cfg,
    });
    reserveDollars += projection.dollars.capHitCurrentYear;
    reserveByPick.push({
      pickId,
      round: projection.round,
      projectedOverall,
      projectedCapHitY1: projection.capHitCurrentYear,
    });
  }
  return {
    teamId,
    draftSeason,
    accountingModel: 'full_roster',
    reserveCurrentYear: roundToDollarM(dollarsToM(reserveDollars)),
    reserveByPick,
    excludedExecutedPickIds,
  };
}

/**
 * Deterministic pre-draft slot order: every team, worst regular-season record
 * first (win% ascending, then point differential ascending, then canonical
 * team id). No lottery and no randomness: the same standings always give the
 * same order. Display projection only — the real draft order is built later
 * by the draft (buildDraftOrder) and may differ.
 *
 * @param {Array<{ id: any, wins?: number, losses?: number, ties?: number, ptsFor?: number, ptsAgainst?: number }>} teams
 * @returns {any[]} team ids in projected pick order
 */
export function buildPreDraftSlotOrder(teams = []) {
  const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  const idKey = (id) => String(id ?? '');
  return (Array.isArray(teams) ? teams : [])
    .filter((t) => t?.id != null)
    .map((t) => {
      const games = n(t.wins) + n(t.losses) + n(t.ties);
      const pct = games > 0 ? (n(t.wins) + n(t.ties) * 0.5) / games : 0.5;
      return { id: t.id, pct, diff: n(t.ptsFor) - n(t.ptsAgainst) };
    })
    .sort((a, b) => (a.pct - b.pct) || (a.diff - b.diff)
      || idKey(a.id).localeCompare(idKey(b.id), 'en', { numeric: true }))
    .map((row) => row.id);
}

/**
 * Fixed projected overall pick number for each pick, from a slot order (see
 * buildPreDraftSlotOrder). A regular pick's slot in its round is its ORIGINAL
 * owner's position in the order; compensatory picks are placed at the end of
 * their round. Picks without an id are skipped.
 *
 * @param {{ picks: object[], slotOrderTeamIds: any[] }} input
 * @returns {Record<string, number>} pickId → projected overall
 */
export function projectPreDraftOverallByPickId({ picks = [], slotOrderTeamIds = [] } = {}) {
  const order = (Array.isArray(slotOrderTeamIds) ? slotOrderTeamIds : []).map((id) => String(id));
  const teamCount = Math.max(1, order.length || 32);
  const out = {};
  for (const pick of Array.isArray(picks) ? picks : []) {
    const pickId = pickIdOf(pick);
    if (pickId == null) continue;
    const round = Math.max(1, Math.min(7, Number.isInteger(Number(pick?.round)) ? Number(pick.round) : 7));
    const original = pick?.originalOwner ?? pick?.originalTeamId ?? pick?.currentOwner ?? pick?.teamId;
    const index = order.indexOf(String(original));
    const slot = pick?.isCompensatory || index < 0 ? teamCount : index + 1;
    out[pickId] = (round - 1) * teamCount + slot;
  }
  return out;
}

/**
 * Projected Year-1 rookie cap reserve BEFORE the draft exists (free agency:
 * meta.draftState is null). Uses the team's unused picks for `draftSeason`
 * with a fixed projected slot map, then defers to computeRookieCapReserve so
 * the dollar math is identical to the in-draft reserve for the same slots.
 * Display-only: never part of offer legality.
 *
 * @param {{ teamId: any, picks: object[], draftSeason: number,
 *           slotOrderTeamIds: any[], config?: object|null }} input
 *        `picks` are the records the team HOLDS (team.picks).
 */
export function computeProjectedRookieCapReserve({ teamId, picks = [], draftSeason, slotOrderTeamIds = [], config = null } = {}) {
  const season = Number(draftSeason);
  const seasonPicks = (Array.isArray(picks) ? picks : [])
    .filter((pick) => pick != null && pickIdOf(pick) != null && pick?.playerId == null)
    .filter((pick) => Number(pick?.season ?? pick?.year) === season)
    // The holder owns the record; stale owner fields are not trusted.
    .map((pick) => ({ ...pick, teamId }));
  const projectedOverallByPickId = projectPreDraftOverallByPickId({ picks: seasonPicks, slotOrderTeamIds });
  const reserve = computeRookieCapReserve({ teamId, picks: seasonPicks, draftSeason, projectedOverallByPickId, config });
  return { ...reserve, projection: 'pre_draft_fixed_slot_order', projectedOverallByPickId };
}

/**
 * Modeled league-wide rookie commitments: the plain sum of modeled pick costs
 * for every supplied pick, overall and by club. NOT a CBA Article 7 pool
 * calculation — see `excludes`.
 */
export function estimateModeledRookieCommitments({ draftLeagueYear = CALIBRATION_LEAGUE_YEAR, picks = [], config = null } = {}) {
  const cfg = config ?? getRookieScaleConfig({ draftLeagueYear });
  const byClub = {};
  let yearOne = 0;
  let total = 0;
  for (const pick of Array.isArray(picks) ? picks : []) {
    const overall = Number(pick?.overall);
    if (!Number.isInteger(overall) || overall < 1) {
      throw new RangeError(`estimateModeledRookieCommitments: pick ${pickIdOf(pick)} has no overall position`);
    }
    const p = projectRookieSlotCost({ overallPick: overall, round: pick?.round, isCompensatory: !!pick?.isCompensatory, config: cfg });
    const club = String(pickOwnerOf(pick));
    byClub[club] ??= { yearOneModeled: 0, totalModeled: 0, picks: 0 };
    byClub[club].yearOneModeled += p.dollars.yearOneRookieSalary;
    byClub[club].totalModeled += p.dollars.totalRookieCompensation;
    byClub[club].picks += 1;
    yearOne += p.dollars.yearOneRookieSalary;
    total += p.dollars.totalRookieCompensation;
  }
  for (const club of Object.keys(byClub)) {
    byClub[club] = {
      yearOneModeled: dollarsToM(byClub[club].yearOneModeled),
      totalModeled: dollarsToM(byClub[club].totalModeled),
      picks: byClub[club].picks,
    };
  }
  return {
    draftLeagueYear: cfg.draftLeagueYear,
    provenance: 'game_model_calibrated',
    description: 'Sum of modeled pick projections; an estimate of league rookie commitments, not an Article 7 pool calculation.',
    leagueYearOneModeled: dollarsToM(yearOne),
    leagueTotalModeled: dollarsToM(total),
    byClub,
    excludes: [
      'yopiems_101pct_floor',
      'rookie_pool_bank_and_interest',
      'official_formula_allotments',
      'article7_baseline_and_minimum_pool_increase',
      'undrafted_rookie_reservation',
      'article7_exclusions',
    ],
  };
}

/** Per-club Undrafted Rookie Reservation (dollars), indexed from 2021. */
export function getUndraftedRookieReservationDollars({ economy = null } = {}) {
  const cap = finitePositive(economy?.currentSalaryCap) ?? CALIBRATION_SALARY_CAP;
  return {
    amount: Math.round(UNDRAFTED_ROOKIE_RESERVATION_2021 * (cap / RESERVATION_BASE_SALARY_CAP_2021)),
    category: 'game_model_calibrated',
    note: '2021 $160,000 reservation indexed by salary-cap growth as a proxy for Total Rookie Compensation Pool growth; cumulative per-club tracking is deferred.',
  };
}
