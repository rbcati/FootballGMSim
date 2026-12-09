/**
 * Player salary-cap projection: the one model behind Financials Year +0..+3
 * and team.projectedCapRoomNextYear.
 *
 * Every number is built from the engine's own pieces, nothing new:
 *  - per-player cap hit per contract year: calculateContractCapHit with the
 *    contract-year offset (scheduled rookie years use their own salary; a
 *    veteran deal repeats its current hit until it expires), on the contract
 *    normalized exactly as recalculateTeamCap normalizes it;
 *  - the $0.01M veteran / whole-dollar rookie split and rounding of
 *    calculateTeamPayroll, so Year +0 equals the worker's capUsed/capRoom;
 *  - dead money as the season rollover moves it: team.deadCap this year,
 *    team.deadMoneyNextYear next year, nothing after;
 *  - the cap ceiling as the rollover sets it: projectNextSeasonEconomy.
 * Staff payroll is an operating expense and is never part of it.
 */
import { calculateContractCapHit, normalizeContractDetails, splitRosterCapHits } from './realisticContracts.js';
import { round2 as roundCents, combineCapAmounts } from './capPrecision.js';
import { normalizeLeagueEconomy, projectNextSeasonEconomy } from '../economy.js';

export const PLAYER_CAP_PROJECTION_YEARS = 4;

function num(v, fallback = 0) {
  const x = Number(v);
  return Number.isFinite(x) ? x : fallback;
}

/** A player's contract normalized as the cap authority (recalculateTeamCap) charges it. */
function capContractOf(player) {
  return normalizeContractDetails(player?.contract ?? {}, player ?? {});
}

/**
 * A player's cap hit `yearOffset` contract years from now ($M), as the cap
 * authority charges it; 0 once the contract has run out.
 */
export function playerCapHitForYear(player, yearOffset = 0) {
  return calculateContractCapHit(capContractOf(player), { includeLikelyIncentives: true, yearOffset }) ?? 0;
}

/**
 * @param {object} args
 * @param {object[]} args.roster          the team's rostered players
 * @param {number}   args.capLimit        this season's cap ceiling (team.capTotal)
 * @param {number}  [args.deadCap]        this season's dead money (team.deadCap)
 * @param {number}  [args.deadMoneyNextYear] dead money already charged to next season
 * @param {object}  [args.economy]        league economy (meta.economy) for cap growth
 * @param {number}  [args.season]         current league year (history label only)
 * @param {number}  [args.years]
 * @returns {{ yearOffset:number, salaryCap:number, playerCommitted:number, deadCap:number, capUsed:number, capRoom:number }[]}
 *   yearOffset 0 is the current season.
 */
export function projectTeamPlayerCap({
  roster = [],
  capLimit,
  deadCap = 0,
  deadMoneyNextYear = 0,
  economy = null,
  season = 0,
  years = PLAYER_CAP_PROJECTION_YEARS,
} = {}) {
  const rows = (Array.isArray(roster) ? roster : []).map((p) => ({ contract: capContractOf(p) }));
  const currentCap = num(capLimit, normalizeLeagueEconomy(economy ?? {}).currentSalaryCap);
  let econ = normalizeLeagueEconomy(economy ?? { baseSalaryCap: currentCap, currentSalaryCap: currentCap });
  const out = [];
  for (let yearOffset = 0; yearOffset < Math.max(1, num(years, PLAYER_CAP_PROJECTION_YEARS)); yearOffset += 1) {
    let salaryCap = currentCap;
    if (yearOffset > 0) {
      econ = projectNextSeasonEconomy(econ, num(season, 0) + yearOffset);
      salaryCap = econ.currentSalaryCap;
    }
    const { legacy, exact } = splitRosterCapHits(
      rows,
      (row) => calculateContractCapHit(row.contract, { includeLikelyIncentives: true, yearOffset }) ?? 0,
    );
    const dead = yearOffset === 0
      ? Math.max(0, num(deadCap, 0))
      : yearOffset === 1 ? Math.max(0, num(deadMoneyNextYear, 0)) : 0;
    const legacyTotal = legacy + dead;
    out.push({
      yearOffset,
      salaryCap,
      playerCommitted: combineCapAmounts(roundCents(legacy), exact),
      deadCap: roundCents(dead),
      capUsed: combineCapAmounts(roundCents(legacyTotal), exact),
      capRoom: combineCapAmounts(roundCents(salaryCap - legacyTotal), -exact),
    });
  }
  return out;
}

/** Next season's projected player-cap room ($M) from a projectTeamPlayerCap result. */
export function projectedCapRoomNextYearOf(projection = []) {
  const next = Array.isArray(projection) ? projection.find((slot) => slot?.yearOffset === 1) : null;
  return next ? next.capRoom : null;
}
