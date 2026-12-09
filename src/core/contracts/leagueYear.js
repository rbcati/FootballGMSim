/**
 * leagueYear.js
 *
 * One place that maps engine state (meta.year, meta.phase) to CBA League
 * Years, so rookie contracts, minimum salaries and reserves agree on dates.
 *
 *   season league year  = meta.year (the season being / just played)
 *   draft league year   = meta.year + 1 (the draft is held after the season
 *                         it follows; drafted rookies' Year 1 is the next one)
 *   contract start year = meta.year + 1 during offseason phases, else meta.year
 */

export const OFFSEASON_CONTRACT_PHASES = Object.freeze([
  'offseason_resign',
  'free_agency',
  'draft_combine',
  'draft',
  'offseason',
]);

function integerYear(meta) {
  const y = Number(meta?.year ?? meta?.season);
  return Number.isInteger(y) ? y : null;
}

/** League year of the season currently being played (or just completed). */
export function getSeasonLeagueYear(meta) {
  return integerYear(meta);
}

/** League year in which rookies taken in the upcoming / current draft play Year 1. */
export function getDraftLeagueYear(meta) {
  const y = integerYear(meta);
  return y == null ? null : y + 1;
}

/** League year a contract signed right now starts in. */
export function getContractStartLeagueYear(meta) {
  const y = integerYear(meta);
  if (y == null) return null;
  return OFFSEASON_CONTRACT_PHASES.includes(String(meta?.phase ?? '')) ? y + 1 : y;
}
