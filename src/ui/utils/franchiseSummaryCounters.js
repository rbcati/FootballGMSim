import { contractRemainingYears } from '../../core/contracts/contractYears.js';
import {
  applyPickOwnershipRepairs,
  buildUngeneratedRegularPicks,
  collectSeasonInventory,
} from '../../core/draft/draftPickInventory.js';

/**
 * Authoritative Franchise Summary counters.
 *
 * Both return `{ isAvailable, count }`: `isAvailable: false` (render "—") only
 * when the underlying data is not hydrated (no roster / pick-inventory array, or
 * no league year). A hydrated empty array is real data and yields `count: 0`.
 */

const UNAVAILABLE = Object.freeze({ isAvailable: false, count: null });

function idKey(value) {
  if (value == null || value === '') return null;
  return String(value);
}

/**
 * Same team-id comparison PR #1816's inventory uses (3 and "3" match).
 */
function teamKey(value) {
  if (value == null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && String(n) === String(value).trim() ? String(n) : String(value);
}

/**
 * EXPIRING: unique active roster players whose contract ends after the current
 * season, with ContractCenter / ReSigningCenter semantics:
 *  - roster scope (core/retention/reSigning.js buildRetentionBoard): the
 *    team's players whose `(status ?? 'active') === 'active'` (IR, practice
 *    squad and other non-active statuses are excluded), and whose `teamId`,
 *    when present, is this team (stale records of traded players excluded);
 *  - expiring: remaining contract years <= 1, read from the contract's
 *    authoritative length (core/contracts/contractYears.js:
 *    contract.years, else contract.yearsRemaining). A player with no recorded
 *    contract length is not counted rather than guessed;
 *  - duplicate player records (same id) are counted once.
 */
export function deriveExpiringContractCount(league, userTeam) {
  if (!userTeam || !Array.isArray(userTeam.roster)) return UNAVAILABLE;
  const teamId = teamKey(userTeam.id);
  const seen = new Set();
  let count = 0;
  for (const player of userTeam.roster) {
    if (!player || typeof player !== 'object') continue;
    if ((player.status ?? 'active') !== 'active') continue;
    const playerTeam = teamKey(player.teamId);
    if (playerTeam != null && teamId != null && playerTeam !== teamId) continue;
    const remaining = contractRemainingYears(player.contract);
    if (remaining == null || remaining > 1) continue;
    const key = idKey(player.id);
    if (key != null) {
      if (seen.has(key)) continue;
      seen.add(key);
    }
    count += 1;
  }
  return { isAvailable: true, count };
}

/**
 * Draft rounds the worker runs (handleStartDraft: settings.draftRounds,
 * default 7, clamped to 1..12).
 */
function leagueDraftRounds(league) {
  const raw = Number(league?.settings?.draftRounds ?? 7);
  return Math.max(1, Math.min(12, Number.isFinite(raw) ? raw : 7));
}

/**
 * NEXT DRAFT PICKS: unique picks the user's franchise owns for the upcoming
 * draft, from PR #1816's canonical pick inventory (`team.picks`, exposed by
 * buildViewState) and its ownership rules (core/draft/draftPickInventory.js):
 *  - upcoming draft = `league.year`: the season-Y draft runs inside league
 *    year Y and handleStartNewSeason rolls the year only after it completes;
 *  - ownership = `currentOwner` after applyPickOwnershipRepairs (legacy records
 *    without one resolve to their holder; in-place commissioner reassignments
 *    resolve to the named owner), so traded-in picks count, traded-away picks
 *    do not, and compensatory awards for the season count;
 *  - only records the draft will use (round 1..draftRounds; others are voided
 *    by resolveDraftSlotsFromInventory), plus the regular picks the draft
 *    creates for rounds no team holds any record of
 *    (buildUngeneratedRegularPicks: they belong to their original team);
 *  - later draft years and duplicate pick ids are excluded.
 */
export function deriveNextDraftPickCount(league, userTeam) {
  const unavailable = { ...UNAVAILABLE, season: null };
  if (!userTeam || !Array.isArray(userTeam.picks)) return unavailable;
  const season = Number(league?.year);
  if (league?.year == null || league?.year === '' || !Number.isFinite(season)) return unavailable;

  const userKey = teamKey(userTeam.id);
  const teams = Array.isArray(league?.teams) && league.teams.some((t) => teamKey(t?.id) === userKey)
    ? league.teams
    : [userTeam];
  const { teams: repairedTeams } = applyPickOwnershipRepairs(teams);
  const rounds = leagueDraftRounds(league);

  const owned = new Set();
  let idlessOwned = 0; // records without an id cannot be de-duplicated; count each
  for (const row of collectSeasonInventory(repairedTeams, season)) {
    if (teamKey(row.pick?.currentOwner ?? row.holderTeamId) !== userKey) continue;
    const round = Number(row.pick?.round);
    if (!Number.isFinite(round) || round < 1 || round > rounds) continue;
    if (row.pickId == null || row.pickId === '') idlessOwned += 1;
    else owned.add(row.pickId);
  }
  const created = buildUngeneratedRegularPicks({
    teams: repairedTeams,
    season,
    rounds,
    draftOrder: repairedTeams.map((t) => t.id),
  });
  for (const pick of created) {
    if (teamKey(pick.currentOwner) === userKey) owned.add(String(pick.id));
  }
  return { isAvailable: true, count: owned.size + idlessOwned, season };
}
