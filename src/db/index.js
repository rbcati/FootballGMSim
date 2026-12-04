import { serializeTeamForPersistence } from './teamPersistence.js';

/**
 * db/index.js
 *
 * IndexedDB abstraction layer for Football GM.
 * Supports multiple league databases and a global meta database for save management.
 */

// ── Configuration ────────────────────────────────────────────────────────────

const GLOBAL_DB_NAME    = 'FootballGM_Meta';
const GLOBAL_DB_VERSION = 1;

// Legacy/Default DB name pattern (will be suffixed with leagueId)
const LEAGUE_DB_PREFIX  = 'FootballGM_League_';
// Version 4: Ensure 'news' and 'advancedStats' stores exist (idempotent upgrade)
const LEAGUE_DB_VERSION = 4;

const STORES = {
  META:          'meta',
  TEAMS:         'teams',
  PLAYERS:       'players',
  ROSTERS:       'rosters',
  GAMES:         'games',
  SEASONS:       'seasons',
  PLAYER_STATS:  'playerStats',
  TRANSACTIONS:  'transactions',
  DRAFT_PICKS:   'draftPicks',
  NEWS:          'news',
};

/**
 * Profiling-only census of the active league's persistent payload.
 *
 * Values are visited one cursor row at a time so the profiler never builds a
 * second getAll()-sized object graph. `serializedBytes` is the UTF-8 size of
 * deterministic JSON payloads; it is not IndexedDB/browser disk allocation
 * (which also includes implementation encoding, indexes, and page overhead).
 */
export async function profileLeagueStorage({ currentSeasonId = null } = {}) {
  const stores = {};
  let totalRows = 0;
  let totalSerializedBytes = 0;

  for (const name of Object.values(STORES)) {
    const measured = await profileStore(name, currentSeasonId);
    stores[name] = measured;
    totalRows += measured.rowCount;
    totalSerializedBytes += measured.serializedBytes;
  }

  for (const measured of Object.values(stores)) {
    measured.percentOfTotal = totalSerializedBytes > 0
      ? Math.round((measured.serializedBytes / totalSerializedBytes) * 10_000) / 100
      : 0;
  }

  return {
    authority: 'approximate-serialized-payload',
    byteEncoding: 'utf-8-json',
    note: 'Estimated serialized payload only; not actual IndexedDB disk allocation.',
    totalRows,
    totalSerializedBytes,
    stores,
  };
}

const GLOBAL_STORES = {
  SAVES: 'saves',
};

// ── State ────────────────────────────────────────────────────────────────────

/** currently active league ID (null if none selected) */
let _activeLeagueId = null;

/**
 * Optional callback invoked when the DB signals it needs a full page reload
 * (e.g. another tab holds a blocking version, or the connection was killed).
 * Set this via setReloadRequiredCallback() from the worker so it can post a
 * message to the UI thread (workers cannot call window.location.reload()).
 */
let _onReloadRequired = null;

export function setReloadRequiredCallback(fn) {
  _onReloadRequired = fn;
}

function _signalReload(reason) {
  console.warn(`[DB] Reload required: ${reason}`);
  if (typeof _onReloadRequired === 'function') {
    try { _onReloadRequired(reason); } catch (_) {}
  }
}

/** Singletons for the active league DB */
let _leagueDB      = null;
let _leagueOpening = null;

/** Singletons for the global meta DB */
let _globalDB      = null;
let _globalOpening = null;

/**
 * Configure which league database is active.
 * Closes any existing connection to a different league.
 */
export function configureActiveLeague(leagueId) {
  if (_activeLeagueId === leagueId) return;

  if (_leagueDB) {
    _leagueDB.close();
    _leagueDB = null;
  }
  // Cancel any in-flight open for the previous league so the next openDB()
  // call starts a fresh connection to the new league instead of returning
  // the old promise.
  _leagueOpening = null;
  _activeLeagueId = leagueId;
}

export function getActiveLeagueId() {
  return _activeLeagueId;
}

// ── Open / Upgrade: League DB ────────────────────────────────────────────────

export function openDB() {
  if (!_activeLeagueId) {
    return Promise.reject(new Error("No active league configured. Call configureActiveLeague(id) first."));
  }

  // Fast path — but verify the connection is still alive.
  // iOS/Safari silently kills IDB connections when the app is backgrounded.
  // A closed connection has objectStoreNames.length === 0 or throws on transaction().
  if (_leagueDB) {
    try {
      // Probe: accessing objectStoreNames on a closed db throws in WebKit.
      // If it succeeds but has no stores, the handle is stale (shouldn't happen
      // on a properly-versioned DB, but guard anyway).
      if (_leagueDB.objectStoreNames.length > 0) {
        return Promise.resolve(_leagueDB);
      }
      // Stale handle — fall through to reopen
      _leagueDB.close();
    } catch (_) {
      // Connection was force-closed by the browser — clean up and reopen.
    }
    _leagueDB = null;
    _leagueOpening = null;
  }
  if (_leagueOpening) return _leagueOpening;

  const dbName = `${LEAGUE_DB_PREFIX}${_activeLeagueId}`;

  _leagueOpening = new Promise((resolve, reject) => {
    let _settled = false;
    const settle = (fn, val) => { if (_settled) return; _settled = true; fn(val); };

    // iOS/Safari guard: IDB open can hang indefinitely after backgrounding.
    // Reject after 15 s so the UI can surface a recoverable error.
    const _timer = setTimeout(() => {
      _leagueOpening = null;
      settle(reject, new Error('IDB open timed out — please reload the app.'));
    }, 15000);

    let req;
    try {
      req = indexedDB.open(dbName, LEAGUE_DB_VERSION);
    } catch (openErr) {
      // indexedDB.open() itself can throw on iOS in certain states.
      clearTimeout(_timer);
      _leagueOpening = null;
      settle(reject, openErr);
      return;
    }

    req.onerror = () => {
      clearTimeout(_timer);
      _leagueOpening = null;
      settle(reject, req.error);
    };

    // onblocked fires on iOS/WebKit when another tab holds a connection at an older
    // version. Close our own stale handle, reject the promise, and signal a reload.
    req.onblocked = () => {
      clearTimeout(_timer);
      _leagueOpening = null;
      if (_leagueDB) { _leagueDB.close(); _leagueDB = null; }
      _signalReload('league_db_blocked');
      settle(reject, new Error('IDB blocked: another tab holds an older version. Please reload.'));
    };

    req.onsuccess = () => {
      clearTimeout(_timer);
      _leagueDB = req.result;
      _leagueOpening = null;
      // When another context upgrades the DB, close gracefully and signal reload.
      _leagueDB.onversionchange = () => {
        _leagueDB.close(); _leagueDB = null; _leagueOpening = null;
        _signalReload('league_db_version_change');
      };
      _leagueDB.onclose = () => { _leagueDB = null; _leagueOpening = null; };
      settle(resolve, _leagueDB);
    };

    req.onupgradeneeded = (event) => {
      const db = event.target.result;

      // Ensure all stores exist (IDEMPOTENT CHECK: Do NOT drop/recreate)
      if (!db.objectStoreNames.contains(STORES.META)) {
        db.createObjectStore(STORES.META, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(STORES.TEAMS)) {
        db.createObjectStore(STORES.TEAMS, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(STORES.PLAYERS)) {
        const ps = db.createObjectStore(STORES.PLAYERS, { keyPath: 'id' });
        ps.createIndex('teamId',   'teamId',   { unique: false });
        ps.createIndex('position', 'pos',      { unique: false });
      }
      if (!db.objectStoreNames.contains(STORES.ROSTERS)) {
        const rs = db.createObjectStore(STORES.ROSTERS, { keyPath: 'id' });
        rs.createIndex('seasonId', 'seasonId', { unique: false });
        rs.createIndex('teamId',   'teamId',   { unique: false });
      }
      if (!db.objectStoreNames.contains(STORES.GAMES)) {
        const gs = db.createObjectStore(STORES.GAMES, { keyPath: 'id' });
        gs.createIndex('seasonId', 'seasonId', { unique: false });
        gs.createIndex('week',     'week',     { unique: false });
        gs.createIndex('homeId',   'homeId',   { unique: false });
        gs.createIndex('awayId',   'awayId',   { unique: false });
      }
      if (!db.objectStoreNames.contains(STORES.SEASONS)) {
        const ss = db.createObjectStore(STORES.SEASONS, { keyPath: 'id' });
        ss.createIndex('year', 'year', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORES.PLAYER_STATS)) {
        const pss = db.createObjectStore(STORES.PLAYER_STATS, { keyPath: 'id' });
        pss.createIndex('seasonId', 'seasonId', { unique: false });
        pss.createIndex('playerId', 'playerId', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORES.TRANSACTIONS)) {
        const ts = db.createObjectStore(STORES.TRANSACTIONS, { keyPath: 'id', autoIncrement: true });
        ts.createIndex('seasonId', 'seasonId', { unique: false });
        ts.createIndex('teamId',   'teamId',   { unique: false });
      }
      if (!db.objectStoreNames.contains(STORES.DRAFT_PICKS)) {
        const dp = db.createObjectStore(STORES.DRAFT_PICKS, { keyPath: 'id' });
        dp.createIndex('currentOwner', 'currentOwner', { unique: false });
        dp.createIndex('year',         'year',         { unique: false });
      }
      if (!db.objectStoreNames.contains(STORES.NEWS)) {
        const ns = db.createObjectStore(STORES.NEWS, { keyPath: 'id', autoIncrement: true });
        ns.createIndex('seasonId', 'seasonId', { unique: false });
        ns.createIndex('week',     'week',     { unique: false });
        ns.createIndex('type',     'type',     { unique: false });
        ns.createIndex('teamId',   'teamId',   { unique: false });
      }
    };
  });

  return _leagueOpening;
}

// ── Open / Upgrade: Global DB ────────────────────────────────────────────────

export function openGlobalDB() {
  // Verify the connection is still alive (iOS kills connections on background).
  if (_globalDB) {
    try {
      if (_globalDB.objectStoreNames.length > 0) {
        return Promise.resolve(_globalDB);
      }
      _globalDB.close();
    } catch (_) {
      // Connection was force-closed — clean up and reopen.
    }
    _globalDB = null;
    _globalOpening = null;
  }
  if (_globalOpening) return _globalOpening;

  _globalOpening = new Promise((resolve, reject) => {
    let _settled = false;
    const settle = (fn, val) => { if (_settled) return; _settled = true; fn(val); };

    const _timer = setTimeout(() => {
      _globalOpening = null;
      settle(reject, new Error('Global IDB open timed out — please reload the app.'));
    }, 15000);

    const req = indexedDB.open(GLOBAL_DB_NAME, GLOBAL_DB_VERSION);

    req.onerror = () => {
      clearTimeout(_timer);
      _globalOpening = null;
      settle(reject, req.error);
    };

    req.onblocked = () => {
      clearTimeout(_timer);
      _globalOpening = null;
      if (_globalDB) { _globalDB.close(); _globalDB = null; }
      _signalReload('global_db_blocked');
      settle(reject, new Error('Global IDB blocked: another tab holds an older version. Please reload.'));
    };

    req.onsuccess = () => {
      clearTimeout(_timer);
      _globalDB = req.result;
      _globalOpening = null;
      _globalDB.onversionchange = () => {
        _globalDB.close(); _globalDB = null; _globalOpening = null;
        _signalReload('global_db_version_change');
      };
      _globalDB.onclose = () => { _globalDB = null; _globalOpening = null; };
      settle(resolve, _globalDB);
    };

    req.onupgradeneeded = (event) => {
      const db = event.target.result;
      if (!db.objectStoreNames.contains(GLOBAL_STORES.SAVES)) {
        // id: leagueId
        db.createObjectStore(GLOBAL_STORES.SAVES, { keyPath: 'id' });
      }
    };
  });

  return _globalOpening;
}

// ── Transaction Helpers ──────────────────────────────────────────────────────

/** Execute transaction on Active League DB */
function txOp(storeName, mode, fn) {
  return openDB().then(db => new Promise((resolve, reject) => {
    const transaction = db.transaction([storeName], mode);
    const store = transaction.objectStore(storeName);
    transaction.onerror = () => reject(transaction.error);
    fn(store, resolve, reject);
  }));
}

/** Execute transaction on Global Meta DB */
function txOpGlobal(storeName, mode, fn) {
  return openGlobalDB().then(db => new Promise((resolve, reject) => {
    const transaction = db.transaction([storeName], mode);
    const store = transaction.objectStore(storeName);
    transaction.onerror = () => reject(transaction.error);
    fn(store, resolve, reject);
  }));
}

// ── Generic Helpers (League DB) ──────────────────────────────────────────────

function dbGet(storeName, key) {
  return txOp(storeName, 'readonly', (store, resolve, reject) => {
    const req = store.get(key);
    req.onsuccess = () => resolve(req.result ?? null);
    req.onerror   = () => reject(req.error);
  });
}

function dbGetBulk(storeName, keys) {
  if (!keys || keys.length === 0) return Promise.resolve([]);
  return txOp(storeName, 'readonly', (store, resolve, reject) => {
    const n = keys.length;
    const results = new Array(n);
    let completed = 0;
    keys.forEach((key, i) => {
      const req = store.get(key);
      req.onsuccess = () => {
        results[i] = req.result ?? null;
        completed++;
        if (completed === n) resolve(results);
      };
      req.onerror = () => reject(req.error);
    });
  });
}

function dbPut(storeName, value) {
  return txOp(storeName, 'readwrite', (store, resolve, reject) => {
    const req = store.put(value);
    req.onsuccess = () => resolve(req.result);
    req.onerror   = () => reject(req.error);
  });
}

function dbDel(storeName, key) {
  return txOp(storeName, 'readwrite', (store, resolve, reject) => {
    const req = store.delete(key);
    req.onsuccess = () => resolve();
    req.onerror   = () => reject(req.error);
  });
}

function dbGetAll(storeName) {
  return txOp(storeName, 'readonly', (store, resolve, reject) => {
    const req = store.getAll();
    req.onsuccess = () => resolve(req.result);
    req.onerror   = () => reject(req.error);
  });
}

function dbGetAllByIndex(storeName, indexName, value) {
  return openDB().then(db => new Promise((resolve, reject) => {
    const transaction = db.transaction([storeName], 'readonly');
    const store = transaction.objectStore(storeName);
    const index = store.index(indexName);
    const req = index.getAll(value);
    req.onsuccess = () => resolve(req.result);
    req.onerror   = () => reject(req.error);
  }));
}

function profileStore(storeName, currentSeasonId) {
  return txOp(storeName, 'readonly', (store, resolve, reject) => {
    let rowCount = 0;
    let serializedBytes = 0;
    let currentSeasonRows = 0;
    const fieldBytes = storeName === STORES.META || storeName === STORES.TEAMS ? {} : null;
    let largestTeamRow = null;
    const gameAge = storeName === STORES.GAMES
      ? { currentSeason: emptySizeBucket(), olderSeasons: emptySizeBucket() }
      : null;
    const encoder = new TextEncoder();
    const req = store.openCursor();
    req.onsuccess = () => {
      const cursor = req.result;
      if (!cursor) {
        const result = {
          rowCount,
          serializedBytes,
          averageBytesPerRow: rowCount > 0 ? Math.round(serializedBytes / rowCount) : 0,
          ...(storeName === STORES.PLAYER_STATS ? { currentSeasonRows } : {}),
        };
        if (fieldBytes) {
          result.topLevelFields = finalizeFieldBytes(fieldBytes, serializedBytes);
          if (largestTeamRow) result.largestTeamRow = {
            ...largestTeamRow,
            topLevelFields: finalizeFieldBytes(largestTeamRow.topLevelFields, largestTeamRow.serializedBytes),
          };
        }
        if (gameAge) result.bySeasonAge = finalizeSizeBuckets(gameAge);
        resolve(result);
        return;
      }
      const rowBytes = utf8JsonBytes(cursor.value, encoder);
      serializedBytes += rowBytes;
      if (fieldBytes && cursor.value && typeof cursor.value === 'object') {
        const rowFields = {};
        for (const [field, value] of Object.entries(cursor.value)) {
          const bytes = utf8JsonBytes(value, encoder);
          fieldBytes[field] = (fieldBytes[field] ?? 0) + bytes;
          if (storeName === STORES.TEAMS) rowFields[field] = bytes;
        }
        if (storeName === STORES.TEAMS && (!largestTeamRow || rowBytes > largestTeamRow.serializedBytes)) {
          largestTeamRow = { id: cursor.value.id ?? null, serializedBytes: rowBytes, topLevelFields: rowFields };
        }
      }
      if (gameAge) {
        const bucket = currentSeasonId != null && String(cursor.value?.seasonId ?? cursor.value?.season) === String(currentSeasonId)
          ? gameAge.currentSeason
          : gameAge.olderSeasons;
        bucket.rowCount += 1;
        bucket.serializedBytes += rowBytes;
      }
      if (storeName === STORES.PLAYER_STATS && currentSeasonId != null && String(cursor.value?.seasonId) === String(currentSeasonId)) currentSeasonRows += 1;
      rowCount += 1;
      cursor.continue();
    };
    req.onerror = () => reject(req.error);
  });
}

function utf8JsonBytes(value, encoder) {
  const serialized = JSON.stringify(value);
  return encoder.encode(serialized === undefined ? 'null' : serialized).byteLength;
}

function finalizeFieldBytes(fieldBytes, parentBytes) {
  return Object.fromEntries(Object.entries(fieldBytes)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([field, serializedBytes]) => [field, {
      serializedBytes,
      percentOfParent: parentBytes > 0 ? Math.round((serializedBytes / parentBytes) * 10_000) / 100 : 0,
    }]));
}

function emptySizeBucket() { return { rowCount: 0, serializedBytes: 0 }; }
function finalizeSizeBuckets(buckets) {
  return Object.fromEntries(Object.entries(buckets).map(([name, bucket]) => [name, {
    ...bucket,
    averageBytesPerRow: bucket.rowCount > 0 ? Math.round(bucket.serializedBytes / bucket.rowCount) : 0,
  }]));
}

function dbPutBulk(storeName, records) {
  if (!records || records.length === 0) return Promise.resolve();
  return openDB().then(db => new Promise((resolve, reject) => {
    const transaction = db.transaction([storeName], 'readwrite');
    const store = transaction.objectStore(storeName);
    transaction.oncomplete = () => resolve();
    transaction.onerror    = () => reject(transaction.error);
    for (const record of records) {
      store.put(record);
    }
  }));
}

// ── Generic Helpers (Global DB) ──────────────────────────────────────────────

function dbGetAllGlobal(storeName) {
  return txOpGlobal(storeName, 'readonly', (store, resolve, reject) => {
    const req = store.getAll();
    req.onsuccess = () => resolve(req.result);
    req.onerror   = () => reject(req.error);
  });
}

function dbPutGlobal(storeName, value) {
  return txOpGlobal(storeName, 'readwrite', (store, resolve, reject) => {
    const req = store.put(value);
    req.onsuccess = () => resolve(req.result);
    req.onerror   = () => reject(req.error);
  });
}

function dbDelGlobal(storeName, key) {
  return txOpGlobal(storeName, 'readwrite', (store, resolve, reject) => {
    const req = store.delete(key);
    req.onsuccess = () => resolve();
    req.onerror   = () => reject(req.error);
  });
}

// ── Public API (Repositories) ────────────────────────────────────────────────

// --- Global Saves ---

export const Saves = {
  loadAll: ()   => dbGetAllGlobal(GLOBAL_STORES.SAVES),
  get:     (id) => txOpGlobal(GLOBAL_STORES.SAVES, 'readonly', (store, resolve, reject) => {
    const req = store.get(id);
    req.onsuccess = () => resolve(req.result ?? null);
    req.onerror   = () => reject(req.error);
  }),
  save:    (s)  => dbPutGlobal(GLOBAL_STORES.SAVES, s),
  put:     (s)  => dbPutGlobal(GLOBAL_STORES.SAVES, s),
  delete:  (id) => dbDelGlobal(GLOBAL_STORES.SAVES, id),
};

// --- Meta (League Specific) ---

export const Meta = {
  load: ()     => dbGet(STORES.META, 'league'),
  save: (meta) => dbPut(STORES.META, { ...meta, id: 'league' }),
};

// --- Teams ---

export const Teams = {
  load:     (id)    => dbGet(STORES.TEAMS, id),
  loadAll:  ()      => dbGetAll(STORES.TEAMS),
  save:     (team)  => dbPut(STORES.TEAMS, serializeTeamForPersistence(team)),
  saveBulk: (teams) => dbPutBulk(STORES.TEAMS, teams.map(serializeTeamForPersistence)),
};

// --- Players ---

export const Players = {
  load:     (id)     => dbGet(STORES.PLAYERS, id),
  loadBulk: (ids)    => dbGetBulk(STORES.PLAYERS, ids),
  loadAll:  ()       => dbGetAll(STORES.PLAYERS),
  byTeam:   (teamId) => dbGetAllByIndex(STORES.PLAYERS, 'teamId', teamId),
  save:     (player) => dbPut(STORES.PLAYERS, player),
  saveBulk: (pls)    => dbPutBulk(STORES.PLAYERS, pls),
  delete:   (id)     => dbDel(STORES.PLAYERS, id),
};

// --- Rosters ---

export const Rosters = {
  id:      (seasonId, teamId) => `${seasonId}_${teamId}`,
  load:    (seasonId, teamId) => dbGet(STORES.ROSTERS, `${seasonId}_${teamId}`),
  bySeason:(seasonId)         => dbGetAllByIndex(STORES.ROSTERS, 'seasonId', seasonId),
  save:    (roster)           => dbPut(STORES.ROSTERS, { ...roster, id: `${roster.seasonId}_${roster.teamId}` }),
};

// --- Games ---

export const Games = {
  load:         (id)       => dbGet(STORES.GAMES, id),
  save:         (game)     => dbPut(STORES.GAMES, game),
  saveBulk:     (games)    => dbPutBulk(STORES.GAMES, games),
  bySeason:     (seasonId) => dbGetAllByIndex(STORES.GAMES, 'seasonId', seasonId),
  bySeasonWeek: (seasonId, week) =>
    dbGetAllByIndex(STORES.GAMES, 'seasonId', seasonId).then(gs => gs.filter(g => g.week === week)),
};

// --- Seasons ---

export const Seasons = {
  load:       (id) => dbGet(STORES.SEASONS, id),
  loadAll:    ()   => dbGetAll(STORES.SEASONS),
  save:       (s)  => dbPut(STORES.SEASONS, s),
  loadRecent: (n)  => dbGetAll(STORES.SEASONS).then(all =>
    all.sort((a, b) => b.year - a.year).slice(0, n)
  ),
};

// --- Player Stats ---

export const PlayerStats = {
  id:       (seasonId, playerId) => `${seasonId}_${playerId}`,
  load:     (seasonId, playerId) => dbGet(STORES.PLAYER_STATS, `${seasonId}_${playerId}`),
  bySeason: (seasonId)           => dbGetAllByIndex(STORES.PLAYER_STATS, 'seasonId', seasonId),
  byPlayer: (playerId)           => dbGetAllByIndex(STORES.PLAYER_STATS, 'playerId', playerId),
  loadAll:  ()                   => dbGetAll(STORES.PLAYER_STATS),
  save:     (stat)               => dbPut(STORES.PLAYER_STATS, {
    ...stat, id: `${stat.seasonId}_${stat.playerId}`
  }),
  saveBulk: (stats) => dbPutBulk(STORES.PLAYER_STATS, stats),
};

// --- Transactions ---

const TRANSACTIONS_RECENT_CAP = 4000;

// ── Direct-write staging (atomic lifecycle transitions) ──────────────────────
// While a multi-step transition that must be all-or-nothing is running (e.g.
// "Sim to Season": auto-draft → season rollover), rows that would normally be
// written straight to the transactions/news stores are held here instead and
// committed inside the rollover's single league-database transaction. If the
// transition fails, the caller discards the stage and nothing was written.
let directWriteStage = null;

export function beginDirectWriteStaging() {
  directWriteStage = { transactions: [], news: [] };
  return directWriteStage;
}

/** Ends staging and returns the held rows (empty arrays when none). */
export function endDirectWriteStaging() {
  const stage = directWriteStage ?? { transactions: [], news: [] };
  directWriteStage = null;
  return stage;
}

/** Removes and returns the held rows while keeping staging active. */
export function takeStagedDirectWrites() {
  if (!directWriteStage) return { transactions: [], news: [] };
  const taken = directWriteStage;
  directWriteStage = { transactions: [], news: [] };
  return taken;
}

/** Where the held rows end now; truncateStagedDirectWrites(mark) drops later ones. */
export function markStagedDirectWrites() {
  return directWriteStage
    ? { transactions: directWriteStage.transactions.length, news: directWriteStage.news.length }
    : null;
}

/** Drops the rows held after `mark` (rows of a step that was rolled back). */
export function truncateStagedDirectWrites(mark) {
  if (!directWriteStage || !mark) return;
  directWriteStage.transactions.length = Math.min(directWriteStage.transactions.length, mark.transactions);
  directWriteStage.news.length = Math.min(directWriteStage.news.length, mark.news);
}

export function isDirectWriteStagingActive() {
  return directWriteStage != null;
}

/**
 * Reads made while staging is active also see the rows held in the stage, so
 * code later in the same transition (the completed-season archive reads the
 * season's transactions after the auto-draft) sees its own writes.
 */
function withStagedRows(kind, rows, matches) {
  const staged = directWriteStage?.[kind];
  if (!staged?.length) return rows;
  const extra = staged.filter(matches);
  if (!extra.length) return rows;
  const stagedIds = new Set(extra.map((r) => r?.id).filter((id) => id != null));
  return [...(rows || []).filter((r) => r?.id == null || !stagedIds.has(r.id)), ...extra];
}

export const Transactions = {
  add:      (tx)       => {
    if (directWriteStage) { directWriteStage.transactions.push(tx); return Promise.resolve(); }
    return dbPut(STORES.TRANSACTIONS, tx);
  },
  addBulk:  (txs)      => {
    if (directWriteStage) { directWriteStage.transactions.push(...(Array.isArray(txs) ? txs : [])); return Promise.resolve(); }
    return dbPutBulk(STORES.TRANSACTIONS, txs);
  },
  bySeason: (seasonId) => dbGetAllByIndex(STORES.TRANSACTIONS, 'seasonId', seasonId)
    .then((rows) => withStagedRows('transactions', rows, (tx) => tx?.seasonId === seasonId)),
  byTeam:   (teamId)   => dbGetAllByIndex(STORES.TRANSACTIONS, 'teamId',   teamId)
    .then((rows) => withStagedRows('transactions', rows, (tx) => tx?.teamId === teamId)),
  /** Full scan — only for filtered activity views; hard-capped for mobile safety. */
  loadRecent: (limit = 500) =>
    dbGetAll(STORES.TRANSACTIONS).then((all) => {
      const sorted = [...withStagedRows('transactions', all || [], () => true)].sort((a, b) => num(b?.id) - num(a?.id));
      const cap = Math.min(TRANSACTIONS_RECENT_CAP, Math.max(1, Number(limit) || 500));
      return sorted.slice(0, cap);
    }),
};

function num(v) {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
}

// --- Draft Picks ---

export const DraftPicks = {
  load:     (id)     => dbGet(STORES.DRAFT_PICKS, id),
  save:     (pick)   => dbPut(STORES.DRAFT_PICKS, pick),
  saveBulk: (picks)  => dbPutBulk(STORES.DRAFT_PICKS, picks),
  byOwner:  (teamId) => dbGetAllByIndex(STORES.DRAFT_PICKS, 'currentOwner', teamId),
  byYear:   (year)   => dbGetAllByIndex(STORES.DRAFT_PICKS, 'year',         year),
  loadAll:  ()       => dbGetAll(STORES.DRAFT_PICKS),
};

// --- News ---

export const News = {
  add:      (item)   => {
    if (directWriteStage) { directWriteStage.news.push(item); return Promise.resolve(); }
    return dbPut(STORES.NEWS, item);
  },
  getRecent:(limit)  => dbGetAll(STORES.NEWS).then(all =>
    all.sort((a, b) => b.timestamp - a.timestamp).slice(0, limit || 50)
  ),
  byTeam:   (teamId) => dbGetAllByIndex(STORES.NEWS, 'teamId', teamId),
};

// ── Atomic multi-store flush ──────────────────────────────────────────────────

function _hasValidKey(record, keyPath) {
  if (!record || typeof record !== 'object') return false;
  const val = record[keyPath];
  return val !== undefined && val !== null;
}

export async function bulkWrite({
  meta          = null,
  teams         = [],
  players       = [],
  playerDeletes = [],
  games         = [],
  seasonStats   = [],
  draftPicks    = [],
  transactions = [],
  seasons      = [],
  news         = [],
} = {}) {
  // Validate records
  const validTeams = teams.map(serializeTeamForPersistence).filter(t => {
    if (_hasValidKey(t, 'id')) return true;
    console.error('[bulkWrite] Dropping team with missing id:', t);
    return false;
  });

  const validPlayers = players.filter(p => {
    if (_hasValidKey(p, 'id')) return true;
    console.error('[bulkWrite] Dropping player with missing id:', p);
    return false;
  });

  const validGames = games.filter(g => {
    if (_hasValidKey(g, 'id')) return true;
    console.error('[bulkWrite] Dropping game with missing id:', g);
    return false;
  });

  const validSeasonStats = seasonStats.filter(s => {
    if (s && s.seasonId != null && s.playerId != null) return true;
    console.error('[bulkWrite] Dropping season stat with missing seasonId/playerId:', s);
    return false;
  });

  const needed = new Set();
  if (meta)                                           needed.add(STORES.META);
  if (validTeams.length)                              needed.add(STORES.TEAMS);
  if (validPlayers.length || playerDeletes.length)    needed.add(STORES.PLAYERS);
  if (validGames.length)                              needed.add(STORES.GAMES);
  if (validSeasonStats.length)                        needed.add(STORES.PLAYER_STATS);
  if (draftPicks.length)                              needed.add(STORES.DRAFT_PICKS);
  if (transactions.length)                            needed.add(STORES.TRANSACTIONS);
  if (seasons.length)                                 needed.add(STORES.SEASONS);
  if (news.length)                                    needed.add(STORES.NEWS);

  if (needed.size === 0) return;

  const db = await openDB();

  return new Promise((resolve, reject) => {
    const tx = db.transaction([...needed], 'readwrite');
    tx.oncomplete = () => resolve();
    tx.onerror    = () => reject(tx.error);
    tx.onabort    = () => reject(new Error('bulkWrite transaction aborted'));

    try {
      if (meta) tx.objectStore(STORES.META).put({ ...meta, id: 'league' });
      for (const t of validTeams) tx.objectStore(STORES.TEAMS).put(t);
      for (const p of validPlayers) tx.objectStore(STORES.PLAYERS).put(p);
      for (const id of playerDeletes) tx.objectStore(STORES.PLAYERS).delete(id);
      for (const g of validGames) tx.objectStore(STORES.GAMES).put(g);
      for (const s of validSeasonStats) {
        tx.objectStore(STORES.PLAYER_STATS).put({
          ...s,
          id: `${s.seasonId}_${s.playerId}`,
        });
      }
      for (const pick of draftPicks) tx.objectStore(STORES.DRAFT_PICKS).put(pick);
      for (const transaction of transactions) tx.objectStore(STORES.TRANSACTIONS).add(transaction);
      for (const season of seasons) tx.objectStore(STORES.SEASONS).put(season);
      for (const item of news) tx.objectStore(STORES.NEWS).add(item);
    } catch (error) {
      tx.abort();
      reject(error);
    }
  });
}

// ── Wipe helpers ─────────────────────────────────────────────────────────────

export async function clearAllData() {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const storeNames = Object.values(STORES);
    const transaction = db.transaction(storeNames, 'readwrite');
    transaction.oncomplete = () => resolve();
    transaction.onerror    = () => reject(transaction.error);
    for (const name of storeNames) {
      transaction.objectStore(name).clear();
    }
  });
}

/**
 * Completely delete the current league database.
 */
export function deleteLeagueDB(leagueId) {
  if (_activeLeagueId === leagueId && _leagueDB) {
    _leagueDB.close();
    _leagueDB = null;
    _activeLeagueId = null;
  }

  return new Promise((resolve, reject) => {
    const req = indexedDB.deleteDatabase(`${LEAGUE_DB_PREFIX}${leagueId}`);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
    req.onblocked = () => console.warn(`Delete blocked for league ${leagueId}`);
  });
}

export { STORES, GLOBAL_STORES };
