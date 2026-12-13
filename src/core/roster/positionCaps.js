/**
 * positionCaps.js — single source of truth for positional roster caps/floors.
 *
 * Two explicit rows:
 *   - 'offseason' : 90-man maxes (K/P may carry 2 while camp competition runs)
 *   - 'regular'   : 53-man maxes (1 K / 1 P belong ONLY on this row)
 *
 * Both rows sum to more than their roster limit so a legal roster is always
 * feasible. Free-agency code (PR G2) must read the row for the roster target
 * it is filling, never a single K/P limit.
 *
 * Every count taken against these tables MUST first run the player's position
 * through normalizePositionGroup(), or a cap on `OL` ignores `OT`/`OG`/`C`.
 */

const GROUP_BY_CODE = Object.freeze({
  OT: 'OL', OG: 'OL', C: 'OL', LT: 'OL', RT: 'OL', LG: 'OL', RG: 'OL', G: 'OL', T: 'OL',
  DE: 'DL', DT: 'DL', EDGE: 'DL', NT: 'DL',
  FS: 'S', SS: 'S',
  FB: 'RB', HB: 'RB',
  MLB: 'LB', OLB: 'LB', ILB: 'LB',
  PK: 'K',
});

export const POSITION_GROUPS = Object.freeze(['QB', 'RB', 'WR', 'TE', 'OL', 'DL', 'LB', 'CB', 'S', 'K', 'P']);

/** Map any stored position code to one of the 11 canonical groups. */
export function normalizePositionGroup(pos) {
  const code = String(pos ?? '').trim().toUpperCase();
  if (!code) return '';
  return GROUP_BY_CODE[code] ?? code;
}

/** Minimum bodies per group an AI roster keeps (consolidated from ai-logic). */
export const POSITION_FLOOR = Object.freeze({
  QB: 2, RB: 2, WR: 3, TE: 1, OL: 5, DL: 4, LB: 3, CB: 2, S: 2, K: 1, P: 1,
});

const OFFSEASON_CAPS = Object.freeze({
  QB: 5, RB: 8, WR: 12, TE: 6, OL: 16, DL: 16, LB: 12, CB: 12, S: 8, K: 2, P: 2,
});

const REGULAR_CAPS = Object.freeze({
  QB: 3, RB: 5, WR: 7, TE: 4, OL: 10, DL: 10, LB: 8, CB: 7, S: 5, K: 1, P: 1,
});

/** @param {'offseason'|'regular'} rosterTarget */
export function getPositionCaps(rosterTarget = 'regular') {
  if (rosterTarget === 'offseason') return OFFSEASON_CAPS;
  if (rosterTarget === 'regular') return REGULAR_CAPS;
  throw new Error(`getPositionCaps: unknown roster target "${rosterTarget}"`);
}

/** Count a roster by normalized position group. */
export function countByPositionGroup(players = []) {
  const counts = {};
  for (const p of players ?? []) {
    const g = normalizePositionGroup(p?.pos);
    if (!g) continue;
    counts[g] = (counts[g] ?? 0) + 1;
  }
  return counts;
}
