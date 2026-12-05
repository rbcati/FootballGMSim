/**
 * Roster departure dispositions (D9).
 *
 * Every player who leaves a roster during an offseason transition must leave
 * with exactly one explicit, logged disposition:
 *
 *   - 'retired'        — retirement rolled this offseason (RETIREMENT row)
 *   - 'expired_to_fa'  — contract ran out; the player is now in the FA pool
 *   - 'released'       — cut by the team (RELEASE row)
 *   - 'traded'         — moved to another team (TRADE row / new teamId)
 *
 * A departure that matches none of these is 'unaccounted' — the "player
 * vanished" defect. The ledger is keyed by canonical player id (never by name
 * or roster index) and keeps the identity captured BEFORE the transition
 * (name, position, remaining contract years) so a retired record that is later
 * evicted from the hot cache is still reported correctly.
 */

import { contractRemainingYears } from '../contracts/contractYears.js';

export const DISPOSITIONS = Object.freeze({
  RETIRED: 'retired',
  EXPIRED_TO_FA: 'expired_to_fa',
  RELEASED: 'released',
  TRADED: 'traded',
  UNACCOUNTED: 'unaccounted',
});

function idKey(id) {
  return id == null ? null : String(id);
}

/** Remaining contract years a player held (contract authority first). */
export function playerRemainingYears(player) {
  const fromContract = contractRemainingYears(player?.contract);
  if (fromContract != null) return fromContract;
  const legacy = Number(player?.contractYearsLeft ?? player?.years);
  return Number.isFinite(legacy) ? legacy : null;
}

/**
 * Identity + contract snapshot of a roster, keyed by canonical id.
 * @param {object[]} players
 * @returns {Map<string, {id:any,name:string|null,pos:string|null,age:number|null,ovr:number|null,yearsRemaining:number|null,baseAnnual:number|null}>}
 */
export function captureRosterIdentity(players = []) {
  const out = new Map();
  for (const p of players) {
    const key = idKey(p?.id);
    if (key == null) continue;
    out.set(key, {
      id: p.id,
      name: p?.name ?? null,
      pos: p?.pos ?? null,
      age: Number.isFinite(Number(p?.age)) ? Number(p.age) : null,
      ovr: Number.isFinite(Number(p?.ovr)) ? Number(p.ovr) : null,
      yearsRemaining: playerRemainingYears(p),
      baseAnnual: Number.isFinite(Number(p?.contract?.baseAnnual)) ? Number(p.contract.baseAnnual) : null,
    });
  }
  return out;
}

/**
 * Build the departure ledger for one team across a transition.
 *
 * @param {object} input
 * @param {Map<string, object>} input.before        captureRosterIdentity() taken before the transition
 * @param {Iterable<any>} input.afterRosterIds      ids on the team's roster after the transition
 * @param {(id:any)=>object|null} input.getPlayer   live record lookup (may return null for evicted retirees)
 * @param {Iterable<object>} [input.retirements]    rows `{ id, reason }` retired during the transition
 * @param {Iterable<object>} [input.expirations]    rows `{ playerId }` whose contracts ran out
 * @param {Iterable<object>} [input.transactions]   transaction rows written during the transition
 * @param {number|string} input.teamId
 */
export function buildDepartureLedger({
  before,
  afterRosterIds,
  getPlayer = () => null,
  retirements = [],
  expirations = [],
  transactions = [],
  teamId,
}) {
  const after = new Set([...(afterRosterIds ?? [])].map(idKey));
  const retiredById = new Map();
  for (const r of retirements) {
    const key = idKey(r?.id ?? r?.playerId);
    if (key != null) retiredById.set(key, r);
  }
  const expiredIds = new Set([...expirations].map((r) => idKey(r?.playerId ?? r?.id)).filter((k) => k != null));
  const txTypesById = new Map();
  for (const tx of transactions) {
    const key = idKey(tx?.details?.playerId ?? tx?.playerId);
    if (key == null) continue;
    if (!txTypesById.has(key)) txTypesById.set(key, new Set());
    txTypesById.get(key).add(String(tx?.type ?? '').toUpperCase());
  }

  const rows = [];
  for (const [key, snap] of before ?? []) {
    if (after.has(key)) continue;
    const live = getPlayer(snap.id) ?? null;
    const txTypes = txTypesById.get(key) ?? new Set();
    let disposition = DISPOSITIONS.UNACCOUNTED;
    let reason = null;
    if (retiredById.has(key) || live?.status === 'retired' || txTypes.has('RETIREMENT')) {
      disposition = DISPOSITIONS.RETIRED;
      reason = retiredById.get(key)?.reason ?? null;
    } else if (expiredIds.has(key) || txTypes.has('CONTRACT_EXPIRED')) {
      disposition = DISPOSITIONS.EXPIRED_TO_FA;
    } else if (txTypes.has('TRADE') || (live?.teamId != null && String(live.teamId) !== String(teamId))) {
      disposition = DISPOSITIONS.TRADED;
    } else if (txTypes.has('RELEASE') || txTypes.has('CUT') || txTypes.has('WAIVE')) {
      disposition = DISPOSITIONS.RELEASED;
    }
    rows.push({
      playerId: snap.id,
      name: snap.name,
      pos: snap.pos,
      age: snap.age,
      ovr: snap.ovr,
      yearsRemaining: snap.yearsRemaining,
      baseAnnual: snap.baseAnnual,
      disposition,
      reason,
      // Where the player is now (null for a retiree evicted from the cache).
      currentStatus: live?.status ?? (disposition === DISPOSITIONS.RETIRED ? 'retired' : null),
      currentTeamId: live?.teamId ?? null,
    });
  }
  rows.sort((a, b) => String(a.disposition).localeCompare(String(b.disposition)) || String(a.name ?? '').localeCompare(String(b.name ?? '')));
  const counts = rows.reduce((acc, row) => { acc[row.disposition] = (acc[row.disposition] ?? 0) + 1; return acc; }, {});
  return {
    teamId,
    rosterBefore: before?.size ?? 0,
    rosterAfter: after.size,
    departures: rows.length,
    counts,
    rows,
    unaccounted: rows.filter((r) => r.disposition === DISPOSITIONS.UNACCOUNTED),
  };
}

function nameList(rows, limit = 6) {
  const label = (r) => {
    const yrs = Number(r?.yearsRemaining);
    const tail = r.disposition === DISPOSITIONS.RETIRED && Number.isFinite(yrs) && yrs > 1 ? `, ${yrs} yrs left` : '';
    return `${r.name ?? `Player ${r.playerId}`}${r.pos ? ` (${r.pos}${tail})` : ''}`;
  };
  const shown = rows.slice(0, limit).map(label).join(', ');
  return rows.length > limit ? `${shown} and ${rows.length - limit} more` : shown;
}

/** One user-facing notice that accounts for every departure in the ledger. */
export function formatDispositionNotice(ledger) {
  if (!ledger || ledger.departures === 0) return null;
  const by = (d) => ledger.rows.filter((r) => r.disposition === d);
  const parts = [];
  const expired = by(DISPOSITIONS.EXPIRED_TO_FA);
  const retired = by(DISPOSITIONS.RETIRED);
  const released = by(DISPOSITIONS.RELEASED);
  const traded = by(DISPOSITIONS.TRADED);
  const unaccounted = by(DISPOSITIONS.UNACCOUNTED);
  if (expired.length) parts.push(`${expired.length} expiring contract${expired.length === 1 ? '' : 's'} ran out and entered free agency: ${nameList(expired)}.`);
  if (retired.length) parts.push(`${retired.length} player${retired.length === 1 ? '' : 's'} retired: ${nameList(retired)}.`);
  if (released.length) parts.push(`${released.length} released: ${nameList(released)}.`);
  if (traded.length) parts.push(`${traded.length} traded: ${nameList(traded)}.`);
  if (unaccounted.length) parts.push(`${unaccounted.length} left without a recorded reason: ${nameList(unaccounted)}.`);
  return `Roster ${ledger.rosterBefore} → ${ledger.rosterAfter} (${ledger.departures} departure${ledger.departures === 1 ? '' : 's'}). ${parts.join(' ')}`;
}
