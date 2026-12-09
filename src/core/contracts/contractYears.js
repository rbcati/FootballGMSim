/**
 * One contract length, stored consistently.
 *
 * A player's remaining contract length historically lived in several places:
 * contract.years, contract.yearsRemaining, contract.yearsTotal and the legacy
 * top-level mirrors player.years / player.yearsTotal / player.contractYearsLeft.
 * Writers updated some of them and readers preferred different ones, so a
 * decremented or newly signed contract could be read (and, on load, repaired)
 * from a stale copy: a 4-year signing showed as 1 year, and a contract that had
 * run down to 1 year was restored to 2 on the next load.
 *
 * syncPlayerContractYears makes the contract the authority at every write:
 * the remaining length is contract.years (falling back to yearsRemaining for
 * writers that only set that), and every copy is set to it. It never invents
 * a length: a contract without a finite remaining length is left untouched.
 */

function finite(value) {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

/** Remaining years recorded on a contract, or null when it has none. */
export function contractRemainingYears(contract) {
  if (!contract || typeof contract !== 'object') return null;
  return finite(contract.years) ?? finite(contract.yearsRemaining);
}

/**
 * Align every copy of the contract length with the contract itself. Mutates
 * and returns `player` (the cache's live record); the contract object is
 * replaced rather than mutated so callers' contract objects (offers,
 * transaction rows) are never changed behind their backs.
 */
export function syncPlayerContractYears(player) {
  const contract = player?.contract;
  const remaining = contractRemainingYears(contract);
  if (remaining === null) return player;
  const total = Math.max(finite(contract.yearsTotal) ?? remaining, remaining);
  if (contract.years !== remaining || contract.yearsRemaining !== remaining || contract.yearsTotal !== total) {
    player.contract = { ...contract, years: remaining, yearsRemaining: remaining, yearsTotal: total };
  }
  if (player.years !== undefined || player.yearsTotal !== undefined) {
    player.years = remaining;
    player.yearsTotal = total;
  }
  if (player.contractYearsLeft !== undefined && player.contractYearsLeft !== null) {
    player.contractYearsLeft = remaining;
  }
  return player;
}

// ── Per-year contract schedule (rookie-scale contracts) ──────────────────────
//
// Rookie-scale contracts carry their full non-prorated pay schedule:
//
//   nonProratedSalaryByYear  one entry per contract year ($M). Each entry is the
//                            COMBINED non-prorated pay for that year: Paragraph 5
//                            salary plus any training-camp roster bonus (the
//                            roster-bonus split is a deferred modeling
//                            simplification; the engine has no roster-bonus
//                            field). contract.baseAnnual always equals the entry
//                            for the current contract year.
//   bonusProrationYears      years the signing bonus is prorated over (4 for a
//                            drafted rookie), independent of yearsTotal so a
//                            future fifth-year option never re-spreads it.
//   rookieContractType       'drafted' | 'undrafted' | null.
//
// The contract year is derived, never stored: `years` (remaining, including the
// current season) only ever ticks down in contractExpiry, so
// index = yearsTotal - years. Malformed values are reported, never clamped.

export const ROOKIE_CONTRACT_TYPES = Object.freeze(['drafted', 'undrafted']);

function isWholeNumber(value) {
  return typeof value === 'number' && Number.isInteger(value);
}

function strictNumber(value) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : NaN;
}

/**
 * The current contract-year index (0 = first year).
 * @returns {{ valid: true, index: number, years: number, yearsTotal: number }
 *          | { valid: false, reason: string }}
 */
export function getContractYearIndex(contract) {
  if (!contract || typeof contract !== 'object') return { valid: false, reason: 'missing_contract' };
  const years = strictNumber(contract.years ?? contract.yearsRemaining);
  const yearsTotal = strictNumber(contract.yearsTotal);
  if (years === null) return { valid: false, reason: 'missing_years' };
  if (yearsTotal === null) return { valid: false, reason: 'missing_years_total' };
  if (Number.isNaN(years) || Number.isNaN(yearsTotal)) return { valid: false, reason: 'non_finite' };
  if (!isWholeNumber(years) || !isWholeNumber(yearsTotal)) return { valid: false, reason: 'non_integer' };
  if (years <= 0 || years > yearsTotal) return { valid: false, reason: 'years_out_of_range' };
  return { valid: true, index: yearsTotal - years, years, yearsTotal };
}

function hasRookieScheduleFields(contract) {
  return contract.nonProratedSalaryByYear !== undefined
    || contract.bonusProrationYears !== undefined
    || (contract.rookieContractType !== undefined && contract.rookieContractType !== null);
}

/**
 * Validate a contract's per-year schedule.
 * @returns {{ status: 'unscheduled' }
 *   | { status: 'scheduled', index, years, yearsTotal, byYear, bonusProrationYears, rookieContractType }
 *   | { status: 'invalid', reason }}
 */
export function getContractSchedule(contract) {
  if (!contract || typeof contract !== 'object' || !hasRookieScheduleFields(contract)) {
    return { status: 'unscheduled' };
  }
  const type = contract.rookieContractType;
  if (!ROOKIE_CONTRACT_TYPES.includes(type)) return { status: 'invalid', reason: 'bad_rookie_type' };
  const idx = getContractYearIndex(contract);
  if (!idx.valid) return { status: 'invalid', reason: `index_invalid:${idx.reason}` };
  const byYear = contract.nonProratedSalaryByYear;
  if (!Array.isArray(byYear)) return { status: 'invalid', reason: 'not_array' };
  if (byYear.length !== idx.yearsTotal) return { status: 'invalid', reason: 'length_mismatch' };
  if (byYear.some((v) => typeof v !== 'number' || !Number.isFinite(v) || v < 0)) {
    return { status: 'invalid', reason: 'non_finite_entry' };
  }
  const bpy = contract.bonusProrationYears;
  if (!isWholeNumber(bpy) || bpy < 1 || bpy > idx.yearsTotal) return { status: 'invalid', reason: 'bad_proration_years' };
  const baseAnnual = strictNumber(contract.baseAnnual);
  if (baseAnnual === null || Number.isNaN(baseAnnual) || Math.abs(byYear[idx.index] - baseAnnual) > 1e-6) {
    return { status: 'invalid', reason: 'active_entry_mismatch' };
  }
  return {
    status: 'scheduled',
    index: idx.index,
    years: idx.years,
    yearsTotal: idx.yearsTotal,
    byYear,
    bonusProrationYears: bpy,
    rookieContractType: type,
  };
}

/** True only for a contract whose rookie schedule validates. */
export function isScheduledRookieContract(contract) {
  return getContractSchedule(contract).status === 'scheduled';
}

/**
 * Non-prorated pay ($M) for the contract year `yearOffset` seasons from now.
 *  - unscheduled (veteran/legacy): baseAnnual for every remaining year
 *    (0 <= yearOffset < years remaining), exactly as before;
 *  - scheduled: that year's schedule entry;
 *  - invalid schedule: baseAnnual for the current year only, null for future years;
 *  - past the end of the contract (or a malformed offset): null.
 * Never falls back to a Year-1 value.
 */
export function getContractYearNonProratedSalary(contract, yearOffset = 0) {
  if (!contract || typeof contract !== 'object') return null;
  if (!isWholeNumber(yearOffset) || yearOffset < 0) return null;
  const schedule = getContractSchedule(contract);
  if (schedule.status === 'scheduled') {
    if (yearOffset >= schedule.years) return null;
    return schedule.byYear[schedule.index + yearOffset];
  }
  const baseAnnual = strictNumber(contract.baseAnnual);
  if (baseAnnual === null || Number.isNaN(baseAnnual)) return null;
  if (schedule.status === 'invalid') return yearOffset === 0 ? baseAnnual : null;
  const remaining = strictNumber(contract.years ?? contract.yearsRemaining ?? contract.yearsTotal);
  if (remaining === null || Number.isNaN(remaining)) return yearOffset === 0 ? baseAnnual : null;
  return yearOffset < Math.max(1, Math.round(remaining)) ? baseAnnual : null;
}

/**
 * Remove the rookie schedule fields. Used wherever a contract is rewritten by
 * spreading the old one (AI extension, commissioner edits, restructures) so a
 * stale rookie schedule can never be applied to new terms.
 */
export function stripRookieSchedule(contract) {
  if (!contract || typeof contract !== 'object') return contract;
  if (!('nonProratedSalaryByYear' in contract) && !('bonusProrationYears' in contract) && !('rookieContractType' in contract)) {
    return contract;
  }
  const { nonProratedSalaryByYear, bonusProrationYears, rookieContractType, ...rest } = contract;
  return { ...rest, rookieContractType: null };
}

/**
 * The contract a NEW signing commits. Offers are built as
 * { baseAnnual, yearsTotal, signingBonus } (the Free Agency offer form) or
 * { baseAnnual, yearsTotal, years } (AI offers): a fresh deal's remaining
 * length is its full term, so years and yearsRemaining are written from
 * yearsTotal when the offer omits them. Without this, readers fell back to the
 * signed player's stale legacy mirror (player.years from the expired deal,
 * usually 1), so a 3- or 4-year free-agent signing read as 1 year after a
 * save/reload and was released as "expiring" the next offseason.
 */
export function signedContractWithLength(contract) {
  if (!contract || typeof contract !== 'object') return contract;
  const total = finite(contract.yearsTotal);
  const remaining = contractRemainingYears(contract) ?? total;
  if (remaining === null) return contract;
  const yearsTotal = Math.max(total ?? remaining, remaining);
  return { ...contract, years: remaining, yearsRemaining: remaining, yearsTotal };
}
