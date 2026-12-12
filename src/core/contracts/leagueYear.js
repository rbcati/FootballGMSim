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
 *
 * Stored draft seasons (pick.season, player.draftYear) stay on the meta.year
 * clock; formatDraftYear / getPickDraftYear map them to the displayed draft
 * year, so a current-draft pick displays getDraftLeagueYear(meta).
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

/**
 * Display draft year for a STORED draft-season value (`pick.season`,
 * `pick.year`, `player.draftYear`, a draft-class season year): the stored
 * value is the league year the draft is held in (meta.year), and the draft is
 * named after the year that follows, exactly as getDraftLeagueYear(meta).
 * Display only: never write the result back into a record, and never pass
 * getDraftLeagueYear's result through it (that is already shifted).
 *
 * @param {number|string|null|undefined} storedSeason
 * @returns {number|null}
 */
export function formatDraftYear(storedSeason) {
  if (storedSeason == null || storedSeason === '' || typeof storedSeason === 'boolean') return null;
  const n = Number(storedSeason);
  return Number.isFinite(n) ? n + 1 : null;
}

/**
 * Display draft year of a pick record (`season`, else the legacy `year`), or
 * of a bare stored season value. Does not mutate the pick.
 *
 * @param {object|number|string|null|undefined} pick
 * @returns {number|null}
 */
export function getPickDraftYear(pick) {
  const raw = typeof pick === 'object' && pick !== null ? (pick.season ?? pick.year) : pick;
  return formatDraftYear(raw);
}

/** League year a contract signed right now starts in. */
export function getContractStartLeagueYear(meta) {
  const y = integerYear(meta);
  if (y == null) return null;
  return OFFSEASON_CONTRACT_PHASES.includes(String(meta?.phase ?? '')) ? y + 1 : y;
}
