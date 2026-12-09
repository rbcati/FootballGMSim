/**
 * rookieWageScale.js
 *
 * Deterministic rookie contract generator. Produces a fully-slotted, fixed
 * contract the moment a player is drafted — bypassing any negotiation or
 * free-agency phase.
 *
 * Every number comes from projectRookieSlotCost (rookieScaleConfig.js), the
 * single source shared with draft affordability checks and the projected
 * rookie cap reserve, so a projection and the signed contract cannot diverge.
 * The contract carries its per-year non-prorated pay (nonProratedSalaryByYear),
 * a 4-year signing-bonus proration window independent of yearsTotal, and
 * rookieContractType: 'drafted'. Global cap constants are never mutated.
 */

import {
  CALIBRATION_LEAGUE_YEAR,
  getRookieScaleConfig,
  projectRookieSlotCost,
} from './rookieScaleConfig.js';

/**
 * Build the contract a projection signs.
 * @param {ReturnType<typeof projectRookieSlotCost>} projection
 */
export function buildDraftedRookieContract(projection) {
  const years = projection.yearsTotal;
  const total = projection.dollars.totalContractValue;
  return {
    years,
    yearsTotal: years,
    yearsRemaining: years,
    baseAnnual: projection.nonProratedSalaryByYear[0],
    signingBonus: projection.signingBonus,
    guaranteedPct: total > 0 ? projection.dollars.guaranteedMoney / total : 0,
    guaranteedMoney: projection.guaranteedMoney,
    optionBonus: 0,
    optionYear: 0,
    hasNoTradeClause: false,
    tagType: 'none',
    rookieScale: true,
    fifthYearOptionEligible: projection.round === 1 && !projection.isCompensatory,
    fifthYearOptionExercised: false,
    restrictedFreeAgent: false,
    incentives: [],
    nonProratedSalaryByYear: projection.nonProratedSalaryByYear.slice(),
    bonusProrationYears: projection.bonusProrationYears,
    rookieContractType: 'drafted',
  };
}

/**
 * Generate the fully-slotted rookie contract for a draft pick.
 *
 * @param {number} overallPickNumber 1-based overall pick (compensatory picks included).
 * @param {object|number} [options]  { draftLeagueYear, economy, round, isCompensatory, config }.
 *   A bare number is read as draftLeagueYear (the league year of the rookies'
 *   first contract year; see leagueYear.getDraftLeagueYear).
 * @throws {RangeError} for a missing or malformed pick number (no silent Round-1 fallback).
 */
export function generateSlottedRookieContract(overallPickNumber, options = {}) {
  const opts = typeof options === 'number' ? { draftLeagueYear: options } : (options ?? {});
  const draftLeagueYear = opts.draftLeagueYear ?? CALIBRATION_LEAGUE_YEAR;
  const config = opts.config ?? getRookieScaleConfig({ draftLeagueYear, economy: opts.economy ?? null });
  const projection = projectRookieSlotCost({
    overallPick: overallPickNumber,
    round: opts.round ?? null,
    isCompensatory: !!opts.isCompensatory,
    config,
  });
  return buildDraftedRookieContract(projection);
}
