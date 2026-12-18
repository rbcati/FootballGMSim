/**
 * faRosterGuard.js — hard roster limits for AI free-agency signings (PR G2).
 *
 * Free agency fills the 90-man offseason roster, so this guard reads ONLY the
 * 'offseason' row of the shared cap table (src/core/roster/positionCaps.js)
 * and the 90-man offseason limit. The 53-man 'regular' row (1 K / 1 P) never
 * applies here. Every position is normalized with positionCaps.js's own
 * normalizePositionGroup (OT/OG/C → OL, DE/DT/EDGE → DL).
 *
 * Every group's cap is hard: an AI team at its cap does not target, bid on or
 * sign another player of that group, and a team at 90 adds no one.
 *
 * Pure: callers pass the roster and any same-day pending adds.
 */
import { normalizePositionGroup, getPositionCaps } from '../roster/positionCaps.js';
import { Constants } from '../constants.js';

/** The roster target free agency fills. */
export const FA_ROSTER_TARGET = 'offseason';

/** The 90-man offseason roster limit. */
export function getFaRosterLimit() {
  return Number(Constants.ROSTER_LIMITS.OFFSEASON);
}

/**
 * Can a team add `player` without passing the 90-man limit or the player's
 * 'offseason' position-group cap?
 *
 * @param {Array}  roster   current roster (players with .pos)
 * @param {object} player   the free agent being considered
 * @param {object} [opts]
 * @param {Array}  [opts.pendingAdds]  players the team may also add the same day (bids placed, wins committed)
 * @returns {{ allowed: boolean, reason: string|null, group: string, count: number, cap: number|null, rosterSize: number, rosterLimit: number }}
 */
export function checkFaRosterGuard(roster = [], player, { pendingAdds = [] } = {}) {
  const caps = getPositionCaps(FA_ROSTER_TARGET);
  const rosterLimit = getFaRosterLimit();
  const all = [...(Array.isArray(roster) ? roster : []), ...(Array.isArray(pendingAdds) ? pendingAdds : [])];
  const group = normalizePositionGroup(player?.pos);
  const cap = caps[group] ?? null;
  const count = all.filter((p) => normalizePositionGroup(p?.pos) === group).length;
  const base = { group, count, cap, rosterSize: all.length, rosterLimit };
  if (all.length + 1 > rosterLimit) return { allowed: false, reason: 'roster_limit', ...base };
  if (cap != null && count + 1 > cap) return { allowed: false, reason: 'position_cap', ...base };
  return { allowed: true, reason: null, ...base };
}
