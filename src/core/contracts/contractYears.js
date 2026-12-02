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
