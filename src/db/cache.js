/**
 * db/cache.js  —  In-worker in-memory cache
 *
 * Lives entirely inside the Web Worker.  The UI thread never touches this.
 *
 * Design:
 *  - Hot data (current season, active rosters, player map) stays in RAM
 *  - Historical seasons use a size-bounded LRU map (default: last 5 seasons)
 *  - A dirty-tracking set tells the worker what needs to be flushed to IndexedDB
 *  - Hard memory budget enforced by pruning the LRU when it fills up
 *
 * Lifecycle:
 *  1. Worker boots → loadFromDB() fills hot data
 *  2. Game logic reads/mutates hot data in place (zero DB round-trips)
 *  3. At end of each week the worker calls flushDirty() to persist changes
 *  4. At end of each season the worker calls archiveSeason() to move season
 *     data into the LRU and wipe per-game stats from RAM
 *
 * Memory budget (rough estimate per season):
 *  - 32 teams × ~55 players = ~1760 player objects ≈ 1–2 MB raw
 *  - ~272 games per season (18 reg + playoffs) ≈ 0.5 MB
 *  - Season summary ≈ 20 KB
 *  Total hot: < 3 MB.  With LRU of 5 seasons: < 15 MB — safe for 200+ seasons.
 */

import { accumulateStatLine } from '../core/simulation/statAggregation.js';
import { syncPlayerContractYears } from '../core/contracts/contractYears.js';

// ── LRU helper ───────────────────────────────────────────────────────────────

/**
 * Minimal LRU cache backed by a Map (insertion-order preserved in JS).
 * When capacity is exceeded the oldest entry is evicted.
 */
class LRU {
  constructor(capacity = 5) {
    this._cap = capacity;
    this._map = new Map();
  }

  get(key) {
    if (!this._map.has(key)) return undefined;
    // refresh (move to end)
    const val = this._map.get(key);
    this._map.delete(key);
    this._map.set(key, val);
    return val;
  }

  set(key, value) {
    if (this._map.has(key)) this._map.delete(key);
    this._map.set(key, value);
    if (this._map.size > this._cap) {
      // evict oldest (first entry)
      const oldest = this._map.keys().next().value;
      this._map.delete(oldest);
    }
  }

  has(key)    { return this._map.has(key); }
  delete(key) { this._map.delete(key); }
  keys()      { return this._map.keys(); }
  get size()  { return this._map.size; }

  /** Evict all entries. */
  clear() { this._map.clear(); }
}

// ── Cache state ──────────────────────────────────────────────────────────────

// ---- Hot (current season) ----

/** League-level metadata (id, userTeamId, phase, currentSeasonId, currentWeek, settings) */
let _meta = null;

/** Map<teamId, teamObject> — full team objects including current-season stats */
const _teams = new Map();

/** Map<playerId, playerObject> — all active (non-retired) players */
const _players = new Map();

/**
 * Current week's games (array of game result objects).
 * Reset to [] at the start of each new week.
 */
let _weekGames = [];

/**
 * Per-player season stat accumulators for the current season.
 * Map<playerId, { seasonId, playerId, teamId, totals: {} }>
 */
const _seasonStats = new Map();

/** Draft picks for current / upcoming years.  Map<pickId, pick> */
const _draftPicks = new Map();

// ---- Cold (recent history, LRU-bounded) ----

/**
 * LRU of past season summaries.
 * Key = seasonId, Value = { id, year, champion, standings[], awards, ... }
 */
const _historyLRU = new LRU(5);

// ---- Dirty tracking ----

/**
 * Sets of keys that have been mutated and need flushing to IndexedDB.
 * Keys match what the DB layer expects:
 *   teams:       teamId
 *   players:     playerId
 *   games:       game objects (stored as array for bulk flush)
 *   seasonStats: `${seasonId}_${playerId}`
 *   draftPicks:  pickId
 *   meta:        'league' (singleton)
 */
const _dirty = {
  meta:        false,
  teams:       new Set(),
  players:     new Set(),
  games:       [],          // accumulates game objects until flush
  seasonStats: new Set(),
  draftPicks:  new Set(),
};

const cloneRollbackValue = (value) => {
  if (value === undefined) return value;
  if (typeof structuredClone === 'function') return structuredClone(value);
  return JSON.parse(JSON.stringify(value));
};

const rollbackReferences = Symbol('rollbackReferences');

const restoreObjectReference = (reference, value) => {
  if (!reference || typeof reference !== 'object' || Array.isArray(reference)) return value;
  for (const key of Object.keys(reference)) delete reference[key];
  Object.assign(reference, value);
  return reference;
};

// ── Read accessors ────────────────────────────────────────────────────────────

export const cache = {

  /** Roll back a single game's hot-cache mutations before the existing atomic DB flush.
   * Only participating team fields/stat rows are copied; roster references stay intact.
   */
  withGameResultTransaction(teamIds, playerIds, commit) {
    const meta = cloneRollbackValue(_meta);
    const teams = teamIds.map(id => [id, _teams.get(id), _teams.has(id) ? { ..._teams.get(id) } : undefined]);
    const stats = [...new Set(playerIds.map(String))].map(id => [id, _seasonStats.get(id), cloneRollbackValue(_seasonStats.get(id))]);
    const gamesLength = _weekGames.length;
    const dirty = {
      meta: _dirty.meta, teams: new Set(_dirty.teams), players: new Set(_dirty.players),
      games: _dirty.games.slice(), seasonStats: new Set(_dirty.seasonStats), draftPicks: new Set(_dirty.draftPicks),
    };
    try { return commit(); } catch (error) {
      _meta = restoreObjectReference(_meta, meta);
      for (const [id, ref, value] of teams) {
        if (ref) _teams.set(id, restoreObjectReference(ref, value)); else _teams.delete(id);
      }
      for (const [id, ref, value] of stats) {
        if (ref) _seasonStats.set(id, restoreObjectReference(ref, value)); else _seasonStats.delete(id);
      }
      _weekGames.length = gamesLength;
      Object.assign(_dirty, dirty);
      throw error;
    }
  },

  // --- START_NEW_SEASON preflight rollback ---

  /**
   * Capture the mutable hot state used by the bounded START_NEW_SEASON roster
   * preflight. The preflight never writes IndexedDB; restoring this snapshot
   * also restores dirty tracking so an aborted projection cannot leak into a
   * later SAVE_NOW/flush.
   */
  snapshotStartNewSeasonState() {
    const snapshot = cloneRollbackValue({
      meta: _meta,
      teams: [..._teams.entries()],
      players: [..._players.entries()],
      weekGames: _weekGames,
      seasonStats: [..._seasonStats.entries()],
      draftPicks: [..._draftPicks.entries()],
      dirty: {
        meta: _dirty.meta,
        teams: [..._dirty.teams],
        players: [..._dirty.players],
        games: _dirty.games,
        seasonStats: [..._dirty.seasonStats],
        draftPicks: [..._dirty.draftPicks],
      },
    });
    snapshot[rollbackReferences] = {
      meta: _meta,
      teams: new Map(_teams),
      players: new Map(_players),
      weekGames: _weekGames,
      seasonStats: new Map(_seasonStats),
      draftPicks: new Map(_draftPicks),
    };
    return snapshot;
  },

  restoreStartNewSeasonState(snapshot) {
    if (!snapshot) return;
    const references = snapshot[rollbackReferences];
    _meta = restoreObjectReference(references?.meta, snapshot.meta);
    _teams.clear();
    snapshot.teams.forEach(([key, value]) => {
      _teams.set(key, restoreObjectReference(references?.teams.get(key), value));
    });
    _players.clear();
    snapshot.players.forEach(([key, value]) => {
      _players.set(key, restoreObjectReference(references?.players.get(key), value));
    });
    if (Array.isArray(references?.weekGames)) {
      references.weekGames.length = 0;
      references.weekGames.push(...snapshot.weekGames);
      _weekGames = references.weekGames;
    } else {
      _weekGames = snapshot.weekGames;
    }
    _seasonStats.clear();
    snapshot.seasonStats.forEach(([key, value]) => {
      _seasonStats.set(key, restoreObjectReference(references?.seasonStats.get(key), value));
    });
    _draftPicks.clear();
    snapshot.draftPicks.forEach(([key, value]) => {
      _draftPicks.set(key, restoreObjectReference(references?.draftPicks.get(key), value));
    });
    _dirty.meta = snapshot.dirty.meta;
    _dirty.teams.clear();
    snapshot.dirty.teams.forEach((key) => _dirty.teams.add(key));
    _dirty.players.clear();
    snapshot.dirty.players.forEach((key) => _dirty.players.add(key));
    _dirty.games.length = 0;
    _dirty.games.push(...snapshot.dirty.games);
    _dirty.seasonStats.clear();
    snapshot.dirty.seasonStats.forEach((key) => _dirty.seasonStats.add(key));
    _dirty.draftPicks.clear();
    snapshot.dirty.draftPicks.forEach((key) => _dirty.draftPicks.add(key));
  },

  // --- Meta ---

  getMeta:           ()    => _meta,
  setMeta:           (m)   => { _meta = { ..._meta, ...m }; _dirty.meta = true; },
  /** Remove one top-level meta field (used to restore a pre-transition meta exactly). */
  deleteMetaKey:     (key) => { if (_meta && Object.prototype.hasOwnProperty.call(_meta, key)) { const { [key]: _removed, ...rest } = _meta; _meta = rest; _dirty.meta = true; } },
  getCurrentSeasonId:()    => _meta?.currentSeasonId ?? null,
  getCurrentWeek:    ()    => _meta?.currentWeek ?? 1,
  getPhase:          ()    => _meta?.phase ?? 'regular',
  getUserTeamId:     ()    => _meta?.userTeamId ?? null,

  // --- Teams ---

  getTeam:      (id)    => _teams.get(id) ?? null,
  getAllTeams:   ()      => [..._teams.values()],
  setTeam:      (team)  => {
    _teams.set(team.id, team);
    _dirty.teams.add(team.id);
  },
  updateTeam:   (id, patch) => {
    const t = _teams.get(id);
    if (!t) return;
    Object.assign(t, patch);
    _dirty.teams.add(id);
  },

  // --- Players ---

  getPlayer:    (id)     => (id != null) ? (_players.get(String(id)) ?? null) : null,
  getAllPlayers: ()       => [..._players.values()],
  getPlayersByTeam: (teamId) => {
    const targetNum = Number(teamId);
    const targetStr = String(teamId);
    return [..._players.values()].filter((p) => {
      if (p?.teamId == null) return false;
      if (p.teamId === teamId) return true;
      if (String(p.teamId) === targetStr) return true;
      return Number.isFinite(targetNum) && Number(p.teamId) === targetNum;
    });
  },
  setPlayer:    (player) => {
    if (!player || player.id == null) return;
    // Every contract write stores one length in every copy (contractYears.js).
    syncPlayerContractYears(player);
    _players.set(String(player.id), player);
    _dirty.players.add(player.id);
  },
  removePlayer: (id)     => {
    if (id == null) return;
    _players.delete(String(id));
    _dirty.players.add(id);          // will be a delete operation during flush
  },
  updatePlayer: (id, patch) => {
    const p = (id != null) ? (_players.get(String(id)) ?? null) : null;
    if (!p) return;
    // A player changing teams (FA signing, trade, draft, waiver/cut) must not
    // carry his old team's depth slot: a stale depthOrder of 1 would outrank
    // the new team's real starter in the sim's depthOrder-first sort.
    const changesTeam = !!patch
      && Object.prototype.hasOwnProperty.call(patch, 'teamId')
      && String(patch.teamId ?? '') !== String(p.teamId ?? '');
    Object.assign(p, patch);
    if (changesTeam
      && !Object.prototype.hasOwnProperty.call(patch, 'depthOrder')
      && !Object.prototype.hasOwnProperty.call(patch, 'depthChart')) {
      p.depthOrder = 0;
      p.depthChart = null;
    }
    if (patch && Object.prototype.hasOwnProperty.call(patch, 'contract')) syncPlayerContractYears(p);
    _dirty.players.add(p.id);
  },

  // --- Weekly games ---

  getWeekGames:  ()      => _weekGames,
  addGame:       (game)  => {
    _weekGames.push(game);
    _dirty.games.push(game);
  },
  clearWeekGames:()      => { _weekGames = []; },

  // --- Season stats ---

  // Always try String key first (that's what updateSeasonStat stores under),
  // then fall back to the raw key for any pre-existing entries.
  getSeasonStat:    (playerId) => _seasonStats.get(String(playerId))
                                ?? _seasonStats.get(playerId)
                                ?? null,
  /** Non-destructive read of all current-season stat entries. */
  getAllSeasonStats: ()        => [..._seasonStats.values()],
  updateSeasonStat: (playerId, teamId, partialTotals, scope = 'regular') => {
    const seasonId = _meta?.currentSeasonId;
    if (!seasonId) return;
    // Always store under a String key so lookups with String(player.id) always hit.
    const key = String(playerId);
    let entry = _seasonStats.get(key);
    if (!entry) {
      entry = { seasonId, playerId: key, teamId, totals: {} };
      _seasonStats.set(key, entry);
    }
    const totals = scope === 'playoffs' ? (entry.playoffTotals ??= {}) : entry.totals;
    accumulateStatLine(partialTotals, totals);
    _dirty.seasonStats.add(playerId);
  },
  /**
   * Restore persisted current-season stat rows from the DB on load.
   *
   * hydrate() clears _seasonStats, and the load pipeline only restores
   * meta/teams/players/draftPicks — so after a reload the accumulators are
   * empty until something backfills them. Without this, any consumer that reads
   * live totals (e.g. the League Stats view model) shows zero leaders for a
   * save that already has recorded games. Does NOT mark anything dirty (the
   * data came straight from the DB) and never clobbers a fresher live entry.
   */
  hydrateSeasonStats: (rows = []) => {
    if (!Array.isArray(rows)) return;
    for (const row of rows) {
      if (!row || row.playerId == null) continue;
      const key = String(row.playerId);
      if (_seasonStats.has(key)) continue; // prefer in-memory (freshest)
      _seasonStats.set(key, {
        seasonId: row.seasonId ?? _meta?.currentSeasonId,
        playerId: key,
        teamId: row.teamId,
        ...(row.playoffTotals ? { playoffTotals: row.playoffTotals } : {}),
        totals: (row.totals && typeof row.totals === 'object') ? row.totals : {},
      });
    }
  },

  // --- Draft picks ---

  getDraftPick:    (id)      => _draftPicks.get(id) ?? null,
  getAllDraftPicks: ()        => [..._draftPicks.values()],
  setDraftPick:    (pick)    => {
    _draftPicks.set(pick.id, pick);
    _dirty.draftPicks.add(pick.id);
  },
  removeDraftPick: (id)      => {
    _draftPicks.delete(id);
    _dirty.draftPicks.add(id);       // signals delete during flush
  },

  // --- History LRU ---

  getHistorySeason: (seasonId) => _historyLRU.get(seasonId),
  setHistorySeason: (seasonId, data) => _historyLRU.set(seasonId, data),

  // ── Dirty tracking ─────────────────────────────────────────────────────────

  /** Returns a snapshot of what needs persisting, then clears dirty flags. */
  drainDirty() {
    const snapshot = {
      meta:        _dirty.meta,
      teams:       [..._dirty.teams],
      players:     [..._dirty.players],
      games:       [..._dirty.games],
      seasonStats: [..._dirty.seasonStats],
      draftPicks:  [..._dirty.draftPicks],
    };
    _dirty.meta = false;
    _dirty.teams.clear();
    _dirty.players.clear();
    _dirty.games.length = 0;
    _dirty.seasonStats.clear();
    _dirty.draftPicks.clear();
    return snapshot;
  },

  /**
   * Re-mark a previously drained snapshot as dirty. Used when a persist attempt
   * fails after drainDirty() already cleared the flags — without this, the
   * drained mutations would be silently lost instead of retried on the next
   * flush. Safe to merge with any mutations accumulated since the drain
   * (IndexedDB writes are idempotent puts).
   */
  restoreDirty(snapshot) {
    if (!snapshot || typeof snapshot !== 'object') return;
    if (snapshot.meta) _dirty.meta = true;
    (snapshot.teams || []).forEach(id => _dirty.teams.add(id));
    (snapshot.players || []).forEach(id => _dirty.players.add(id));
    if (Array.isArray(snapshot.games)) _dirty.games.push(...snapshot.games);
    (snapshot.seasonStats || []).forEach(id => _dirty.seasonStats.add(id));
    (snapshot.draftPicks || []).forEach(id => _dirty.draftPicks.add(id));
  },

  isDirty() {
    return (
      _dirty.meta ||
      _dirty.teams.size > 0 ||
      _dirty.players.size > 0 ||
      _dirty.games.length > 0 ||
      _dirty.seasonStats.size > 0 ||
      _dirty.draftPicks.size > 0
    );
  },

  /**
   * Returns true if a league is currently loaded in memory.
   * Used to prevent accidental DB overwrites if flushDirty() is called prematurely.
   */
  isLoaded() {
    return !!(_meta && _meta.id);
  },

  // ── Bootstrap / archive helpers ────────────────────────────────────────────

  /**
   * Hydrate the cache from DB-loaded objects.
   * Called once at worker startup.
   */
  hydrate({ meta, teams, players, draftPicks } = {}) {
    if (meta)       { _meta = meta; }
    if (teams)      { _teams.clear(); teams.forEach(t => _teams.set(t.id, t)); }
    if (players)    {
      _players.clear();
      players.forEach(p => {
        if (p && p.id != null) _players.set(String(p.id), p);
      });
    }
    if (draftPicks) { _draftPicks.clear(); draftPicks.forEach(dp => _draftPicks.set(dp.id, dp)); }
    _weekGames = [];
    _seasonStats.clear();
    // Do NOT mark anything dirty — data just came from DB
  },

  /**
   * Archive the current season's stat accumulators and return them
   * as an array ready for DB bulk-insert.  Clears RAM after archiving.
   */
  archiveSeasonStats() {
    const rows = [..._seasonStats.values()];
    _seasonStats.clear();
    return rows;
  },

  /**
   * Reset everything (used when starting a brand-new league or resetting save).
   */
  reset() {
    _meta = null;
    _teams.clear();
    _players.clear();
    _weekGames = [];
    _seasonStats.clear();
    _draftPicks.clear();
    _historyLRU.clear();
    _dirty.meta = false;
    _dirty.teams.clear();
    _dirty.players.clear();
    _dirty.games.length = 0;
    _dirty.seasonStats.clear();
    _dirty.draftPicks.clear();
  },

  /**
   * Evict retired players from the hot cache (memory management).
   * Called AFTER flushDirty() so their updated records are already in DB.
   * Does NOT add to the dirty set — the DB already has the latest version.
   */
  evictRetired() {
    for (const [id, p] of _players) {
      if (p.status === 'retired') _players.delete(id);
    }
  },

  /** Diagnostic: approximate item count per bucket */
  stats() {
    return {
      teams:       _teams.size,
      players:     _players.size,
      seasonStats: _seasonStats.size,
      draftPicks:  _draftPicks.size,
      historyLRU:  _historyLRU.size,
      pendingGames: _dirty.games.length,
    };
  },
};
