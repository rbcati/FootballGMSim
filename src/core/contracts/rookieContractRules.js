/**
 * rookieContractRules.js
 *
 * Rules that apply to rookie contracts after they are signed:
 *
 *  - Undrafted rookie (UDFA) initial contracts: a player released undrafted
 *    carries udfaStatus 'unsigned' until his first signing, which always
 *    produces a 3-year minimum-salary contract with a signing bonus limited by
 *    the per-club Undrafted Rookie Reservation, prorated over the 3 years. That
 *    signing flips udfaStatus to 'signed'; every later signing (and any player
 *    whose status is missing or unknown) gets ordinary veteran treatment, and
 *    a veteran contract never carries a rookie schedule (rookieContractType null).
 *
 *  - ROOKIE_LOCKOUT: a rookie contract cannot be extended, renegotiated or
 *    restructured until after the final regular season of its lockout period.
 *    Drafted contracts unlock at contract-year index 2 (the third season), and
 *    undrafted contracts at index 1 (the second season), once that season's
 *    regular season is over: phase 'playoffs' or 'offseason_resign'. Later
 *    years are unlocked. Anything unexpected — an unknown rookie type, an
 *    invalid year index, a missing or unknown phase — stays locked.
 */

import {
  ROOKIE_CONTRACT_TYPES,
  getContractYearIndex,
  stripRookieSchedule,
} from './contractYears.js';
import { getMinimumSalaryDollars } from './minimumSalary.js';
import {
  CALIBRATION_LEAGUE_YEAR,
  UNDRAFTED_ROOKIE_YEARS,
  getUndraftedRookieReservationDollars,
} from './rookieScaleConfig.js';
import { getContractStartLeagueYear } from './leagueYear.js';
import { dollarsToM } from './capPrecision.js';

export const UDFA_STATUS = Object.freeze({ UNSIGNED: 'unsigned', SIGNED: 'signed' });

/** Every phase the engine can rest in. */
export const LEAGUE_PHASES = Object.freeze([
  'preseason',
  'regular',
  'playoffs',
  'offseason_resign',
  'offseason',
  'free_agency',
  'draft_combine',
  'draft',
]);

/** Phases in which the lockout's final season counts as complete. */
export const ROOKIE_UNLOCK_PHASES = Object.freeze(['playoffs', 'offseason_resign']);

/** Contract-year index at which each rookie contract type can unlock. */
export const ROOKIE_UNLOCK_YEAR_INDEX = Object.freeze({ drafted: 2, undrafted: 1 });

export const ROOKIE_LOCKOUT_CODE = 'ROOKIE_LOCKOUT';

/**
 * Phase used by the lockout check. Older saves rest in the legacy 'offseason'
 * phase for the re-signing window (handleAdvanceOffseason still accepts it),
 * so it is read as 'offseason_resign'. Every other value is returned
 * unchanged; ROOKIE_UNLOCK_PHASES itself stays explicit.
 */
export function normalizeLockoutPhase(phase) {
  return phase === 'offseason' ? 'offseason_resign' : phase;
}

function contractOf(playerOrContract) {
  if (!playerOrContract || typeof playerOrContract !== 'object') return null;
  if (playerOrContract.contract && typeof playerOrContract.contract === 'object') return playerOrContract.contract;
  if ('rookieContractType' in playerOrContract || 'baseAnnual' in playerOrContract) return playerOrContract;
  return null;
}

/**
 * Lockout detail for a player (or a bare contract) in a phase.
 * @returns {{ locked: boolean, code: string|null, reason: string, rookieContractType?: string, index?: number, unlockIndex?: number }}
 */
export function getRookieLockoutDetail(playerOrContract, { phase: rawPhase } = {}) {
  const phase = normalizeLockoutPhase(rawPhase);
  const contract = contractOf(playerOrContract);
  const type = contract?.rookieContractType;
  if (type == null) return { locked: false, code: null, reason: 'not_rookie_contract' };
  if (!ROOKIE_CONTRACT_TYPES.includes(type)) {
    return { locked: true, code: ROOKIE_LOCKOUT_CODE, reason: 'unknown_rookie_contract_type', rookieContractType: type };
  }
  const idx = getContractYearIndex(contract);
  if (!idx.valid) {
    return { locked: true, code: ROOKIE_LOCKOUT_CODE, reason: `invalid_year_index:${idx.reason}`, rookieContractType: type };
  }
  const unlockIndex = ROOKIE_UNLOCK_YEAR_INDEX[type];
  const base = { rookieContractType: type, index: idx.index, unlockIndex };
  if (!LEAGUE_PHASES.includes(String(phase ?? ''))) {
    return { ...base, locked: true, code: ROOKIE_LOCKOUT_CODE, reason: 'unknown_phase' };
  }
  if (idx.index < unlockIndex) {
    return { ...base, locked: true, code: ROOKIE_LOCKOUT_CODE, reason: 'before_unlock_season' };
  }
  if (idx.index === unlockIndex && !ROOKIE_UNLOCK_PHASES.includes(phase)) {
    return { ...base, locked: true, code: ROOKIE_LOCKOUT_CODE, reason: 'unlock_season_not_complete' };
  }
  return { ...base, locked: false, code: null, reason: 'unlocked' };
}

export function isRookieRenegotiationLocked(playerOrContract, options = {}) {
  return getRookieLockoutDetail(playerOrContract, options).locked;
}

/** Human-readable lockout message for the UI and worker responses. */
export function describeRookieLockout(detail, playerName = 'This player') {
  if (!detail?.locked) return null;
  if (detail.reason === 'unknown_phase' || String(detail.reason).startsWith('invalid') || detail.reason === 'unknown_rookie_contract_type') {
    return `${playerName} is on a rookie contract that cannot be renegotiated right now.`;
  }
  const season = detail.rookieContractType === 'undrafted' ? 'second' : 'third';
  return `${playerName} is on a rookie contract: no extension, renegotiation or restructure until after his ${season} regular season.`;
}

/**
 * Lockout the profile and contract surfaces should show.
 * An attached `contract.rookieLockout` is used only when it was computed for
 * the phase being rendered (`viewPhase`); otherwise the detail is computed
 * from the contract and `phase`, the same way the worker does.
 *
 * @returns {{ locked: boolean, detail: object, message: string|null }}
 */
export function getDisplayedRookieLockout(player, phase) {
  const attached = player?.contract?.rookieLockout;
  const detail = attached && typeof attached.locked === 'boolean' && attached.viewPhase === phase
    ? attached
    : getRookieLockoutDetail(player, { phase });
  return {
    locked: !!detail.locked,
    detail,
    message: describeRookieLockout(detail, player?.name ?? 'This player'),
  };
}

/**
 * Rookie-lockout view for UI and worker surfaces.
 *
 * `canExtend` and `canRestructure` only mean "not blocked by the rookie
 * lockout". They do NOT replace the other eligibility checks: a restructure
 * still needs restructureEngine.canRestructure() (years left, restructure
 * count, base salary, dead-cap threshold) and an extension still goes through
 * the worker's evaluateExtensionTerms (demand, agent, cap room).
 *
 * @returns {{ canExtend: boolean, canRestructure: boolean, locked: boolean, detail: object, message: string|null }}
 */
export function getRookieRenegotiationEligibility(player, { phase } = {}) {
  const detail = getRookieLockoutDetail(player, { phase });
  const message = describeRookieLockout(detail, player?.name ?? 'This player');
  return {
    canExtend: !detail.locked,
    canRestructure: !detail.locked,
    locked: detail.locked,
    detail,
    message,
  };
}

/**
 * The initial 3-year UDFA contract.
 * Non-prorated pay is the Article 26 minimum for (LY, 0 CS), (LY+1, 1 CS),
 * (LY+2, 2 CS). The signing bonus is limited to the club's Undrafted Rookie
 * Reservation and rounded down to a whole-dollar multiple of 3 so each year's
 * proration is exact.
 *
 * @param {object} args
 * @param {number} args.startLeagueYear
 * @param {number} [args.signingBonus=0]  requested bonus ($M)
 * @param {object} [args.economy]
 */
export function buildUdfaContract({ startLeagueYear, signingBonus = 0, economy = null } = {}) {
  const ly = Number(startLeagueYear);
  if (!Number.isInteger(ly)) throw new RangeError(`buildUdfaContract: startLeagueYear must be an integer (got ${startLeagueYear})`);
  const years = UNDRAFTED_ROOKIE_YEARS;
  const npDollars = Array.from({ length: years }, (_, y) => getMinimumSalaryDollars(ly + y, y));
  const reservation = getUndraftedRookieReservationDollars({ economy }).amount;
  const requested = Math.max(0, Math.round((Number(signingBonus) || 0) * 1e6));
  const bonusDollars = Math.floor(Math.min(requested, reservation) / years) * years;
  const totalDollars = npDollars.reduce((t, v) => t + v, 0) + bonusDollars;
  return {
    years,
    yearsTotal: years,
    yearsRemaining: years,
    baseAnnual: dollarsToM(npDollars[0]),
    signingBonus: dollarsToM(bonusDollars),
    guaranteedPct: totalDollars > 0 ? bonusDollars / totalDollars : 0,
    guaranteedMoney: dollarsToM(bonusDollars),
    optionBonus: 0,
    optionYear: 0,
    hasNoTradeClause: false,
    tagType: 'none',
    rookieScale: true,
    fifthYearOptionEligible: false,
    fifthYearOptionExercised: false,
    restrictedFreeAgent: false,
    incentives: [],
    nonProratedSalaryByYear: npDollars.map(dollarsToM),
    bonusProrationYears: years,
    rookieContractType: 'undrafted',
  };
}

/** True only for a player whose first (UDFA) contract is still unsigned. */
export function isUnsignedUdfa(player) {
  return player?.udfaStatus === UDFA_STATUS.UNSIGNED;
}

/**
 * The contract a free-agent signing actually commits, plus the player patch
 * it requires. Every initial signing path (user sign, accepted offer, AI
 * free-agency day, roster-minimum fill) goes through here.
 *
 *  - udfaStatus 'unsigned' → the 3-year UDFA contract (the offered bonus,
 *    limited by the reservation, is kept; offered salary and length are not),
 *    and udfaStatus flips to 'signed'.
 *  - anything else (veterans, signed UDFAs, missing/unknown status) → the
 *    offered contract with any rookie schedule removed (rookieContractType
 *    null); an offer with no rookie fields is committed unchanged.
 *
 * @returns {{ contract: object, playerPatch: object, treatment: 'udfa_initial'|'veteran' }}
 */
export function resolveFreeAgentSigning(player, offeredContract, { meta = null } = {}) {
  if (isUnsignedUdfa(player)) {
    const startLeagueYear = getContractStartLeagueYear(meta) ?? CALIBRATION_LEAGUE_YEAR;
    const contract = buildUdfaContract({
      startLeagueYear,
      signingBonus: offeredContract?.signingBonus ?? 0,
      economy: meta?.economy ?? null,
    });
    return { contract, playerPatch: { udfaStatus: UDFA_STATUS.SIGNED }, treatment: 'udfa_initial' };
  }
  // stripRookieSchedule sets rookieContractType to null whenever the offer
  // carried any rookie field; an offer without one is returned unchanged.
  return { contract: stripRookieSchedule(offeredContract), playerPatch: {}, treatment: 'veteran' };
}
