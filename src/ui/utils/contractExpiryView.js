import { planContractExpiry } from '../../core/contracts/contractExpiry.js';

/**
 * EXPIRING contracts, as the engine will process them.
 *
 * The authority is core/contracts/contractExpiry.js `planContractExpiry`, the
 * pure plan executeContractExpiry applies when the re-signing window closes.
 * A contract "expires" when that plan RELEASES the player:
 *  - rostered: teamId set, status not free_agent / retired / draft_eligible /
 *    draft_pool / deleted / removed, so injured-reserve and practice-squad
 *    players count;
 *  - has a contract with a recorded length (contract.years, else
 *    contract.yearsRemaining, else player.years) of 1 or less;
 *  - not re-committed in the window (extended, tagged, franchise_tagged,
 *    rfa_tendered players are retained, not released).
 * Players without a contract are skipped, never guessed.
 *
 * The UI only holds the team's view-state roster (buildViewState sends no
 * league.players), whose entries may omit teamId; the roster is the team's,
 * so a missing teamId is filled in. A record naming another team is that
 * team's (a stale entry) and is not counted here.
 */

function teamKey(value) {
  if (value == null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && String(n) === String(value).trim() ? String(n) : String(value);
}

/**
 * The team's roster as engine-shaped player records: one record per player id
 * (first wins, as the worker cache keys players by id), teamId filled in when
 * the view-state entry omits it. Returns null when the roster is not hydrated.
 */
export function teamRosterPlayers(team) {
  if (!team || !Array.isArray(team.roster)) return null;
  const seen = new Set();
  const out = [];
  for (const player of team.roster) {
    if (!player || typeof player !== 'object') continue;
    const id = player.id == null || player.id === '' ? null : String(player.id);
    if (id != null) {
      if (seen.has(id)) continue;
      seen.add(id);
    }
    out.push(player.teamId == null || player.teamId === '' ? { ...player, teamId: team.id } : player);
  }
  return out;
}

/**
 * `{ isAvailable, count, playerIds }`: the team's players whose contracts the
 * engine would release. `isAvailable: false` (render "—") only when the roster
 * is not hydrated; a hydrated roster with none yields `count: 0`.
 */
export function deriveExpiringContracts(team) {
  const players = teamRosterPlayers(team);
  if (!players) return { isAvailable: false, count: null, playerIds: [] };
  const key = teamKey(team.id);
  const playerIds = planContractExpiry(players).releases
    .filter((release) => teamKey(release.teamId) === key)
    .map((release) => release.playerId);
  return { isAvailable: true, count: playerIds.length, playerIds };
}
