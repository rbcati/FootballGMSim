/**
 * minimumSalary.js — CBA Article 26 Active/Inactive List minimum salary,
 * looked up by (league year, credited seasons).
 *
 * Official 2026 tiers (official_cba): 0 CS $885,000 · 1 CS $1,005,000 ·
 * 2 CS $1,075,000 · 3 CS $1,145,000 · 4–6 CS $1,215,000 · 7+ CS $1,300,000.
 * Each fixed tier rises $45,000 per League Year across the 2020 CBA term
 * (2021–2030; e.g. 2025 0 CS $840,000, 2027 0 CS $930,000, 2030 0 CS
 * $1,065,000 and 7+ CS $1,480,000).
 *
 * Outside 2021–2030 the same +$45,000/year step is continued as a labeled
 * game-model assumption (the CBA expires after 2030). Years before 2021 use
 * the 2021 table (game-model assumption).
 *
 * A drafted rookie in contract year y (0-based) is modeled with y credited
 * seasons, so a 2026 rookie earns $885K / $1.050M / $1.165M / $1.280M in
 * 2026–2029 ($4.380M total).
 */

const TIERS_2026 = Object.freeze([885_000, 1_005_000, 1_075_000, 1_145_000, 1_215_000, 1_300_000]);
const TABLE_BASE_YEAR = 2026;
const ANNUAL_STEP = 45_000;
const CBA_FIRST_YEAR = 2021;
const CBA_LAST_YEAR = 2030;

export const MINIMUM_SALARY_PROVENANCE = Object.freeze({
  official: `official_cba (Article 26, League Years ${CBA_FIRST_YEAR}–${CBA_LAST_YEAR})`,
  extrapolated: 'game_model_assumption (+$45,000/League Year continued after 2030; 2021 table before 2021)',
});

function tierIndex(creditedSeasons) {
  if (creditedSeasons <= 3) return creditedSeasons;
  if (creditedSeasons <= 6) return 4;
  return 5;
}

/** Minimum salary in whole dollars. Throws on a malformed year or credited-season count. */
export function getMinimumSalaryDollars(leagueYear, creditedSeasons) {
  const year = Number(leagueYear);
  const cs = Number(creditedSeasons);
  if (!Number.isInteger(year)) throw new RangeError(`getMinimumSalary: leagueYear must be an integer (got ${leagueYear})`);
  if (!Number.isInteger(cs) || cs < 0) throw new RangeError(`getMinimumSalary: creditedSeasons must be a non-negative integer (got ${creditedSeasons})`);
  const effectiveYear = Math.max(CBA_FIRST_YEAR, year);
  return TIERS_2026[tierIndex(cs)] + ANNUAL_STEP * (effectiveYear - TABLE_BASE_YEAR);
}

/** Minimum salary in engine $M units. */
export function getMinimumSalary(leagueYear, creditedSeasons) {
  return getMinimumSalaryDollars(leagueYear, creditedSeasons) / 1e6;
}

/** Provenance category for a league year's table. */
export function getMinimumSalaryProvenance(leagueYear) {
  const year = Number(leagueYear);
  return year >= CBA_FIRST_YEAR && year <= CBA_LAST_YEAR ? 'official_cba' : 'game_model_assumption';
}
