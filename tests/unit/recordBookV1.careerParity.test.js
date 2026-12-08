/**
 * Parity guard for the record-book career-leader aggregation.
 *
 * Two independent references:
 *   1. GOLDEN: `__snapshots__/recordBookV1.careerParity.golden.json` was captured
 *      from the unmodified brute-force implementation (origin/main bc584073)
 *      before the single-pass optimization. Only `updatedAt` is normalized.
 *   2. ORACLE: a self-contained re-implementation of the original brute-force
 *      career aggregation below. It imports NO production helper, so it cannot
 *      share code with the optimized path.
 *
 * Pinned (pre-existing) semantics: first archived row wins for duplicate
 * same-season rows (mid-season trades), last live line wins for duplicate
 * live seasons, stable tie order follows the `players` order, `source` labels,
 * and live/archive season-key matching (`s:<season>`).
 */
import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import { rebuildRecordBookV1, getCareerStats } from '../../src/core/recordBookV1.js';

// ── Independent oracle (original brute-force behaviour, test-local only) ──────

const O_KEYS = [
  'passingYards', 'passingTD', 'rushingYards', 'rushingTD', 'receivingYards',
  'receivingTD', 'tackles', 'sacks', 'interceptions', 'fieldGoalsMade',
];
const O_LABELS = {
  passingYards: 'Passing yards',
  passingTD: 'Passing touchdowns',
  rushingYards: 'Rushing yards',
  rushingTD: 'Rushing touchdowns',
  receivingYards: 'Receiving yards',
  receivingTD: 'Receiving touchdowns',
  tackles: 'Tackles',
  sacks: 'Sacks',
  interceptions: 'Defensive interceptions',
  fieldGoalsMade: 'Field goals made',
};

function oNum(v) {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
}

function oNormalizeRow(row) {
  if (!row || typeof row !== 'object') return null;
  const out = {
    playerId: row.playerId ?? row.id ?? null,
    playerName: row.playerName ?? row.name ?? null,
    pos: row.pos ?? null,
    teamId: row.teamId != null ? Number(row.teamId) : null,
    teamAbbr: row.teamAbbr != null && row.teamAbbr !== '' ? String(row.teamAbbr) : null,
    age: row.age != null ? oNum(row.age) : null,
    year: row.year != null ? oNum(row.year) : null,
    seasonId: row.seasonId != null ? String(row.seasonId) : null,
    gamesPlayed: oNum(row.gamesPlayed),
    passYds: oNum(row.passYds),
    passTDs: oNum(row.passTDs),
    passInts: oNum(row.passInts),
    rushYds: oNum(row.rushYds),
    rushTDs: oNum(row.rushTDs),
    recYds: oNum(row.recYds),
    recTDs: oNum(row.recTDs),
    tackles: oNum(row.tackles),
    sacks: oNum(row.sacks),
    defInts: oNum(row.defInts),
    fgMade: oNum(row.fgMade),
    xpMade: oNum(row.xpMade),
  };
  if (out.playerId == null) return null;
  return out;
}

function oSeasonRows(season) {
  const raw = season?.playerSeasonStatsV1?.rows;
  if (!Array.isArray(raw)) return [];
  return raw.map(oNormalizeRow).filter(Boolean);
}

function oRowToLine(row) {
  const r = oNormalizeRow(row);
  if (!r) return null;
  const seasonToken = r.seasonId ?? r.year;
  if (seasonToken == null || String(seasonToken) === '') return null;
  return {
    season: seasonToken,
    passYds: r.passYds,
    passTDs: r.passTDs,
    rushYds: r.rushYds,
    rushTDs: r.rushTDs,
    recYds: r.recYds,
    recTDs: r.recTDs,
    tackles: r.tackles,
    sacks: r.sacks,
    fgMade: r.fgMade,
    defInts: r.defInts,
    ints: r.passInts,
    gamesPlayed: r.gamesPlayed,
    team: r.teamAbbr ?? (r.teamId != null ? String(r.teamId) : 'FA'),
    year: r.year,
    seasonId: r.seasonId,
    pos: r.pos,
  };
}

function oLineKey(line) {
  if (!line) return '';
  if (line.season != null && String(line.season) !== '') return `s:${String(line.season)}`;
  if (line.seasonId != null) return `s:${String(line.seasonId)}`;
  if (line.year != null) return `y:${oNum(line.year)}`;
  return '';
}

function oDedupe(lines) {
  const buckets = new Map();
  for (const line of lines || []) {
    const sid = line?.season != null ? String(line.season) : line?.year != null ? String(line.year) : '';
    if (!sid) continue;
    buckets.set(sid, {
      season: line.season ?? line.year,
      passYds: oNum(line.passYds ?? line.passingYards),
      passTDs: oNum(line.passTDs ?? line.passingTDs),
      rushYds: oNum(line.rushYds ?? line.rushingYards),
      rushTDs: oNum(line.rushTDs ?? line.rushingTDs),
      recYds: oNum(line.recYds ?? line.receivingYards),
      recTDs: oNum(line.recTDs ?? line.receivingTDs),
      tackles: oNum(line.tackles),
      sacks: oNum(line.sacks),
      fgMade: oNum(line.fgMade ?? line.fieldGoalsMade),
      defInts: oNum(line.defInts ?? line.defInterceptions ?? line.interceptionsDef),
    });
  }
  return [...buckets.values()];
}

const O_FIELD = {
  passingYards: (l) => oNum(l.passYds ?? l.passingYards),
  passingTD: (l) => oNum(l.passTDs ?? l.passingTDs),
  rushingYards: (l) => oNum(l.rushYds ?? l.rushingYards),
  rushingTD: (l) => oNum(l.rushTDs ?? l.rushingTDs),
  receivingYards: (l) => oNum(l.recYds ?? l.receivingYards),
  receivingTD: (l) => oNum(l.recTDs ?? l.receivingTDs),
  tackles: (l) => oNum(l.tackles),
  sacks: (l) => oNum(l.sacks),
  interceptions: (l) => oNum(l.defInts ?? l.defInterceptions ?? l.interceptionsDef),
  fieldGoalsMade: (l) => oNum(l.fgMade ?? l.fieldGoalsMade),
};

function oTotalsFromPlayer(player) {
  const lines = oDedupe(player?.careerStats);
  const out = {};
  for (const k of O_KEYS) out[k] = 0;
  for (const line of lines) for (const k of O_KEYS) out[k] += O_FIELD[k](line);
  return out;
}

function oCollectArchiveOnly(playerId, leagueHistory, existingLineKeys) {
  const keys = new Set(existingLineKeys || []);
  const out = [];
  if (playerId == null) return out;
  for (const season of leagueHistory || []) {
    for (const row of oSeasonRows(season)) {
      if (String(row.playerId) !== String(playerId)) continue;
      const conv = oRowToLine(row);
      if (!conv) continue;
      const k = oLineKey(conv);
      if (!k || keys.has(k)) continue;
      keys.add(k);
      out.push(conv);
    }
  }
  return out;
}

function oCareerStats(player, leagueHistory = []) {
  const deduped = oDedupe(player?.careerStats);
  const existingKeys = deduped.map((l) => oLineKey(l)).filter(Boolean);
  const archiveOnly = oCollectArchiveOnly(player?.id ?? player?.playerId, leagueHistory, existingKeys);
  const merged = oDedupe([...deduped, ...archiveOnly]);
  return oTotalsFromPlayer({ ...player, careerStats: merged });
}

function oTopN(players, leagueHistory, recordKey, n = 10) {
  const rows = [];
  for (const p of players || []) {
    const deduped = oDedupe(p?.careerStats);
    const existingKeys = deduped.map((l) => oLineKey(l)).filter(Boolean);
    const archiveOnly = oCollectArchiveOnly(p?.id ?? p?.playerId, leagueHistory, existingKeys);
    const totals = oCareerStats(p, leagueHistory);
    const v = oNum(totals[recordKey]);
    if (v <= 0) continue;
    rows.push({
      recordKey,
      label: O_LABELS[recordKey],
      value: v,
      playerId: p.id ?? p.playerId,
      playerGuid: p.playerGuid ?? null,
      playerName: p.name,
      position: p.pos,
      teamId: p.teamId ?? null,
      teamName: null,
      teamAbbr: null,
      year: null,
      sourceSeasonId: null,
      statKey: recordKey,
      source: archiveOnly.length ? 'careerStats+archiveV1' : 'careerStats',
    });
  }
  rows.sort((a, b) => b.value - a.value);
  return rows.slice(0, n);
}

function oCareerLeaders(players, leagueHistory) {
  const out = {};
  for (const key of O_KEYS) out[key] = oTopN(players, leagueHistory, key, 10);
  return out;
}

// ── Fixture builders ──────────────────────────────────────────────────────────

const STAT_FIELDS = ['passYds', 'passTDs', 'rushYds', 'rushTDs', 'recYds', 'recTDs', 'tackles', 'sacks', 'defInts', 'fgMade'];

function season(seasonId, year, rows, extra = {}) {
  return {
    year,
    seasonId,
    id: seasonId,
    standings: [],
    playerSeasonStatsV1: { schemaVersion: 1, rows, meta: { source: 'seasonStats', partial: false, createdAt: 't' } },
    ...extra,
  };
}

function statBlock(seed) {
  const out = {};
  STAT_FIELDS.forEach((f, i) => { out[f] = ((seed * 7 + i * 13) % 41) + 1; });
  return out;
}

function deterministicCases() {
  const cases = {};

  // 1. All 10 categories, >10 qualifiers each, live + archive-only seasons.
  {
    const ids = Array.from({ length: 14 }, (_, i) => `p${i}`);
    const hist = [1, 2, 3, 4, 5].map((s) => season(`s${s}`, 2025 + s, ids.map((id, i) => ({
      playerId: id, playerName: `Name ${id}`, pos: 'WR', teamId: i % 4, year: 2025 + s, seasonId: `s${s}`, gamesPlayed: 17, ...statBlock(i * 5 + s),
    }))));
    hist[0].standings = [{ id: 1, name: 'A', abbr: 'A', wins: 12, losses: 5, ties: 0, pf: 400, pa: 300 }];
    const players = ids.map((id, i) => ({
      id, name: `Name ${id}`, pos: 'WR', teamId: i % 4,
      careerStats: [1, 2, 3].map((s) => ({ season: `s${s}`, ...statBlock(i * 5 + s + 100) })),
    }));
    cases.allCategories = { leagueHistory: hist, players };
  }

  // 2. Ties, including the rank-10 / rank-11 boundary; order follows players[].
  {
    const rush = [50, 50, 40, 40, 40, 30, 30, 30, 30, 30, 30, 20, 20];
    const order = [7, 3, 11, 0, 9, 1, 12, 5, 2, 10, 4, 8, 6];
    const players = order.map((i) => ({
      id: `t${i}`, name: `Tie ${i}`, pos: 'RB', teamId: 1,
      careerStats: [{ season: 's1', passYds: 100, rushYds: rush[i], tackles: i % 2 ? 9 : 9 }],
    }));
    cases.ties = { leagueHistory: [], players };
  }

  // 3. 3-, 4- and 5-season cohorts, mixed live / archive-only seasons.
  {
    const hist = [1, 2, 3, 4, 5].map((s) => {
      const rows = [];
      if (s <= 3) rows.push({ playerId: 'A', seasonId: `s${s}`, year: 2025 + s, passYds: 1000 * s, passTDs: 5 + s });
      if (s <= 4) rows.push({ playerId: 'B', seasonId: `s${s}`, year: 2025 + s, rushYds: 300 * s, rushTDs: s });
      rows.push({ playerId: 'C', seasonId: `s${s}`, year: 2025 + s, recYds: 200 * s, recTDs: s, tackles: 1 });
      if (s >= 2) rows.push({ playerId: 'D', seasonId: `s${s}`, year: 2025 + s, tackles: 40 + s, sacks: s / 2, defInts: 1 });
      rows.push({ playerId: 'E', seasonId: `s${s}`, year: 2025 + s, fgMade: 20 + s });
      return season(`s${s}`, 2025 + s, rows);
    });
    const players = [
      { id: 'A', name: 'Alpha', pos: 'QB', teamId: 1, careerStats: [{ season: 's1', passYds: 1000, passTDs: 6 }] },
      { id: 'B', name: 'Bravo', pos: 'RB', teamId: 2, careerStats: [{ season: 's1', rushYds: 300, rushTDs: 1 }, { season: 's2', rushYds: 600, rushTDs: 2 }] },
      { id: 'C', name: 'Charlie', pos: 'WR', teamId: 3, careerStats: [] },
      { id: 'D', name: 'Delta', pos: 'LB', teamId: 4, careerStats: [{ season: 's4', tackles: 44, sacks: 2, defInts: 1 }, { season: 's5', tackles: 45, sacks: 2.5, defInts: 1 }] },
      // Live line keyed by year while the archive keys the same season by seasonId → both count (pinned).
      { id: 'E', name: 'Echo', pos: 'K', teamId: 5, careerStats: [{ season: 2027, fgMade: 22 }] },
    ];
    cases.multiSeasonCohorts = { leagueHistory: hist, players };
  }

  // 4. Retired players: ranked when passed in; archive-only retirees not passed in are absent.
  {
    const hist = [season('s1', 2026, [
      { playerId: 'R1', seasonId: 's1', year: 2026, passYds: 4000 },
      { playerId: 'R2', seasonId: 's1', year: 2026, passYds: 5000 },
      { playerId: 'X1', seasonId: 's1', year: 2026, passYds: 3000 },
    ]), season('s2', 2027, [{ playerId: 'X1', seasonId: 's2', year: 2027, passYds: 3500 }])];
    const players = [
      { id: 'R1', name: 'Retiree', pos: 'QB', status: 'retired', teamId: null, careerStats: [{ season: 's0', passYds: 2000 }] },
      { id: 'X1', name: 'Active', pos: 'QB', status: 'active', teamId: 3, careerStats: [{ season: 's2', passYds: 3500 }] },
    ];
    cases.retired = { leagueHistory: hist, players };
  }

  // 5. Mid-season trades: multiple same-season rows → first row wins; live dup lines → last wins.
  {
    const hist = [season('s1', 2026, [
      { playerId: 'T1', seasonId: 's1', year: 2026, teamId: 1, recYds: 300 },
      { playerId: 'T2', seasonId: 's1', year: 2026, teamId: 2, recYds: 500 },
      { playerId: 'T1', seasonId: 's1', year: 2026, teamId: 2, recYds: 500 },
      { playerId: 'T2', seasonId: 's1', year: 2026, teamId: 1, recYds: 300 },
      { playerId: 'T3', seasonId: 's1', year: 2026, teamId: 1, recYds: 999 },
    ]), season('s2', 2027, [
      { playerId: 'T4', seasonId: 's2', year: 2027, teamId: 1, recYds: 100 },
      { playerId: 'T4', seasonId: 's2', year: 2027, teamId: 3, recYds: 200 },
    ])];
    const players = [
      { id: 'T1', name: 'Traded One', pos: 'WR', teamId: 2, careerStats: [] },
      { id: 'T2', name: 'Traded Two', pos: 'WR', teamId: 1 },
      { id: 'T3', name: 'Live Wins', pos: 'WR', teamId: 1, careerStats: [{ season: 's1', recYds: 10 }] },
      { id: 'T4', name: 'Dup Live', pos: 'WR', teamId: 3, careerStats: [{ season: 's1', recYds: 70 }, { season: 's1', recYds: 80 }] },
    ];
    cases.traded = { leagueHistory: hist, players };
  }

  // 6. Live / archive season boundary.
  {
    const hist = [season('s3', 2028, [
      { playerId: 'B1', seasonId: 's3', year: 2028, tackles: 50 },
      { playerId: 'B2', seasonId: 's3', year: 2028, tackles: 60 },
      { playerId: 'B3', year: 2028, tackles: 70 },
      { playerId: 'B4', tackles: 80 },
      { playerId: 'B5', seasonId: '', year: 2029, tackles: 90 },
      { playerId: 'B6', seasonId: 's3', year: 2028, tackles: 5 },
    ])];
    const players = [
      { id: 'B1', name: 'Same Key', pos: 'LB', careerStats: [{ season: 's3', tackles: 50 }] },
      { id: 'B2', name: 'Year Key', pos: 'LB', careerStats: [{ season: 2028, tackles: 60 }] },
      { id: 'B3', name: 'Year Only Row', pos: 'LB', careerStats: [{ season: '2028', tackles: 70 }] },
      { id: 'B4', name: 'No Season Row', pos: 'LB', careerStats: [] },
      { id: 'B5', name: 'Empty SeasonId', pos: 'LB', careerStats: [{ season: '', year: 2029, tackles: 1 }] },
      { id: 'B6', name: 'Year Field Line', pos: 'LB', careerStats: [{ year: 2029, tackles: 7 }] },
    ];
    cases.boundary = { leagueHistory: hist, players };
  }

  // 7. Malformed rows, seasons and players.
  {
    const hist = [
      null,
      {},
      { year: 2026, playerSeasonStatsV1: { rows: 'not-an-array' } },
      { year: 2026, playerSeasonStatsV1: null },
      season('s1', 2026, [
        null, 42, 'str', {}, { playerId: null, recYds: 5 },
        { id: 'm1', seasonId: 's1', recYds: 101 },
        { playerId: 'm2', seasonId: 's1', recYds: '120' },
        { playerId: 'm3', seasonId: 's1', recYds: Number.NaN, rushYds: 33 },
        { playerId: 'm4', seasonId: 's1', recYds: Number.POSITIVE_INFINITY, rushYds: 44 },
        { playerId: 'm5', seasonId: 's1', recYds: -50, rushYds: 55 },
        { playerId: 'm6', teamId: '7', year: '2027', recYds: 66.5, teamAbbr: '' },
      ]),
    ];
    const players = [
      null,
      {},
      { id: 'm1', name: 'Id Field' },
      { playerId: 'm2', name: 'PlayerId Only' },
      { id: null, playerId: 'm3', name: 'Null Id Fallback' },
      { id: 'm4', name: 'Infinite', careerStats: [null, { recYds: 9 }, { season: 's0', recYds: 'x' }] },
      { id: 'm5', name: 'Negative', careerStats: [{ season: 's0', rushYds: -10 }] },
      { id: 'm6', name: 'String Year', careerStats: undefined },
      { name: 'No Id', careerStats: [{ season: 's1', recYds: 77 }] },
    ];
    cases.malformed = { leagueHistory: hist, players };
  }

  // 8. Id matching: 0, '', null, 'null', number vs string.
  {
    const hist = [season('s1', 2026, [
      { playerId: 0, seasonId: 's1', sacks: 10 },
      { playerId: '0', seasonId: 's1', sacks: 11 },
      { playerId: '', seasonId: 's1', sacks: 12 },
      { playerId: 'null', seasonId: 's1', sacks: 13 },
      { playerId: 7, seasonId: 's1', sacks: 14 },
      { playerId: '7', seasonId: 's2', sacks: 15 },
      { playerId: 'undefined', seasonId: 's1', sacks: 16 },
    ])];
    const players = [
      { id: 0, name: 'Zero' },
      { id: '0', name: 'Zero String' },
      { id: '', name: 'Empty' },
      { id: 'null', name: 'Null String' },
      { id: null, name: 'Null' },
      { id: undefined, playerId: null, name: 'Undefined' },
      { id: 7, name: 'Seven' },
      { id: '7', name: 'Seven String' },
    ];
    cases.idMatching = { leagueHistory: hist, players };
  }

  // 9. Empty archives / inputs.
  cases.emptyAll = {};
  cases.emptyArrays = { leagueHistory: [], players: [] };
  cases.emptyNulls = { leagueHistory: null, players: null };
  cases.emptyHistoryWithPlayers = { leagueHistory: undefined, players: [{ id: 'q', name: 'Q', careerStats: [{ season: 's1', passYds: 10 }] }] };
  cases.emptyPlayersWithHistory = { leagueHistory: [season('s1', 2026, [{ playerId: 'z', seasonId: 's1', passYds: 10 }])], players: [] };
  cases.emptySeasonsInHistory = { leagueHistory: [season('s1', 2026, []), season('s2', 2027, [])], players: [{ id: 'q', careerStats: [] }] };

  // 10. Source labels and duplicate player objects.
  {
    const shared = { id: 'D1', name: 'Shared Ref', pos: 'TE', teamId: 1, careerStats: [{ season: 's1', recYds: 40 }] };
    const hist = [season('s1', 2026, [{ playerId: 'D1', seasonId: 's1', recYds: 40 }]), season('s2', 2027, [{ playerId: 'D1', seasonId: 's2', recYds: 60 }, { playerId: 'L1', seasonId: 's2', recYds: 60 }])];
    const players = [
      shared,
      shared,
      { ...shared, careerStats: [{ season: 's1', recYds: 40 }, { season: 's2', recYds: 60 }] },
      { id: 'L1', name: 'Live Only', pos: 'TE', careerStats: [{ season: 's2', recYds: 60 }] },
      { id: 'L2', name: 'Guid', playerGuid: 'g-L2', pos: 'TE', careerStats: [{ season: 's2', recYds: 60 }] },
    ];
    cases.sourceAndDuplicates = { leagueHistory: hist, players };
  }

  // Previous record book carried forward (exercises unchanged merge blocks too).
  cases.withPreviousBook = {
    leagueHistory: cases.multiSeasonCohorts.leagueHistory,
    players: cases.multiSeasonCohorts.players,
    previousRecordBook: {
      schemaVersion: 1,
      singleSeasonV1: { passingYards: { recordKey: 'passingYards', value: 6000, playerId: 'old', playerName: 'Legend', year: 2020, sourceSeasonId: 's0', source: 'archivedSeason' } },
      teamSeasonV1: { wins: { recordKey: 'wins', value: 16, teamId: 9, year: 2020, sourceSeasonId: 's0' } },
      singleSeason: { rushYd: { value: 2100, holderId: 'oldrb', holderName: 'Old RB', year: 2019 } },
    },
  };
  return cases;
}

// Inputs on which the original implementation throws (error message parity).
function errorCases() {
  const base = deterministicCases().multiSeasonCohorts;
  return {
    historyIsSet: () => ({ leagueHistory: new Set(base.leagueHistory), players: base.players }),
    historyNotIterable: () => ({ leagueHistory: { a: 1 }, players: base.players }),
    playersNotIterableWithHistory: () => ({ leagueHistory: base.leagueHistory, players: { a: 1 } }),
    playersNotIterableNoHistory: () => ({ leagueHistory: [], players: { a: 1 } }),
    careerStatsNotIterable: () => ({ leagueHistory: [], players: [{ id: 'x', careerStats: { a: 1 } }] }),
    // Iterable but non-array players + non-empty history: original throws at `(players || []).some`.
    playersSetWithHistory: () => ({ leagueHistory: base.leagueHistory, players: new Set(base.players) }),
  };
}

// Non-array but iterable `players` the original accepts without throwing.
function iterableCases() {
  const base = deterministicCases().multiSeasonCohorts;
  return {
    playersAsSetNoHistory: () => ({ leagueHistory: [], players: new Set(base.players) }),
    // One-shot generator: the original iterates `players` once per record key,
    // so only the first key sees players. Pinned as-is.
    playersAsGeneratorNoHistory: () => ({ leagueHistory: [], players: (function* gen() { yield* base.players; }()) }),
  };
}

// ── Seeded random leagues ─────────────────────────────────────────────────────

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomLeague(seed) {
  const rnd = mulberry32(seed);
  const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
  const nSeasons = Math.floor(rnd() * 6);
  const nPlayers = Math.floor(rnd() * 40);
  const idPool = [0, '0', '', 'null', 1, '1', 2, 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8', 'p9', 10, 11, 'x12'];
  const value = () => {
    const r = rnd();
    if (r < 0.45) return 0;
    if (r < 0.85) return Math.floor(rnd() * 60);
    if (r < 0.9) return Math.round(rnd() * 400) / 4;
    if (r < 0.94) return -Math.floor(rnd() * 20);
    if (r < 0.97) return String(Math.floor(rnd() * 30));
    return pick([Number.NaN, 'x', null, undefined, Number.POSITIVE_INFINITY]);
  };
  const seasonIds = Array.from({ length: nSeasons }, (_, i) => (rnd() < 0.85 ? `s${i}` : pick([null, `s${Math.max(0, i - 1)}`, ''])));
  const leagueHistory = [];
  for (let i = 0; i < nSeasons; i += 1) {
    const sid = seasonIds[i];
    const rows = [];
    const nRows = Math.floor(rnd() * 25);
    for (let r = 0; r < nRows; r += 1) {
      const roll = rnd();
      if (roll < 0.03) { rows.push(null); continue; }
      if (roll < 0.05) { rows.push({ recYds: 5 }); continue; }
      const row = {
        [rnd() < 0.9 ? 'playerId' : 'id']: pick(idPool),
        seasonId: rnd() < 0.9 ? sid : undefined,
        year: rnd() < 0.85 ? 2026 + i : pick([null, String(2026 + i)]),
        pos: pick(['QB', 'RB', 'WR', 'LB', 'CB', 'K']),
        teamId: Math.floor(rnd() * 4),
      };
      for (const f of STAT_FIELDS) row[f] = value();
      rows.push(row);
      if (rnd() < 0.1) rows.push({ ...row, teamId: 9, recYds: value() }); // mid-season trade duplicate
    }
    const shape = rnd();
    if (shape < 0.05) leagueHistory.push(null);
    else if (shape < 0.1) leagueHistory.push({ year: 2026 + i });
    else leagueHistory.push(season(sid, 2026 + i, rows));
  }
  const players = [];
  for (let p = 0; p < nPlayers; p += 1) {
    const roll = rnd();
    if (roll < 0.02) { players.push(null); continue; }
    if (roll < 0.03) { players.push(5); continue; }
    const id = pick(idPool);
    const careerStats = [];
    const nLines = Math.floor(rnd() * 5);
    for (let l = 0; l < nLines; l += 1) {
      const si = Math.floor(rnd() * Math.max(1, nSeasons));
      const line = {};
      const seasonShape = rnd();
      if (seasonShape < 0.7) line.season = seasonIds[si] ?? `s${si}`;
      else if (seasonShape < 0.8) line.season = 2026 + si;
      else if (seasonShape < 0.9) line.year = 2026 + si;
      else line.season = '';
      for (const f of STAT_FIELDS) {
        const alias = rnd() < 0.1;
        const key = alias ? ({ passYds: 'passingYards', recYds: 'receivingYards', fgMade: 'fieldGoalsMade', defInts: 'defInterceptions' }[f] ?? f) : f;
        line[key] = value();
      }
      careerStats.push(rnd() < 0.03 ? null : line);
    }
    const player = { name: `N${p}`, pos: pick(['QB', 'RB', 'WR', 'LB']), teamId: rnd() < 0.8 ? Math.floor(rnd() * 4) : undefined };
    const idShape = rnd();
    if (idShape < 0.8) player.id = id;
    else if (idShape < 0.9) player.playerId = id;
    else if (idShape < 0.95) { player.id = null; player.playerId = id; }
    if (rnd() < 0.1) player.status = 'retired';
    if (rnd() < 0.1) player.playerGuid = `g${p}`;
    if (rnd() < 0.9) player.careerStats = careerStats;
    players.push(player);
  }
  return { leagueHistory, players };
}

const RANDOM_LEAGUES = 300;
const RANDOM_BASE_SEED = 1684;

// ── Helpers ───────────────────────────────────────────────────────────────────

const normalizeBook = (book) => ({ ...book, updatedAt: '<normalized>' });
const hashOf = (obj) => createHash('sha256').update(JSON.stringify(obj)).digest('hex').slice(0, 16);

function deepFreeze(value, seen = new Set()) {
  if (!value || typeof value !== 'object' || seen.has(value)) return value;
  seen.add(value);
  for (const v of Object.values(value)) deepFreeze(v, seen);
  return Object.freeze(value);
}

function captureError(fn) {
  try {
    fn();
    return null;
  } catch (error) {
    return `${error?.name}: ${error?.message}`;
  }
}

function buildGolden() {
  const cases = deterministicCases();
  const golden = { cases: {}, careerStats: {}, errors: {}, iterables: {}, randomLeagueHashes: [] };
  for (const [name, input] of Object.entries(cases)) {
    golden.cases[name] = normalizeBook(rebuildRecordBookV1(input));
    golden.careerStats[name] = (Array.isArray(input.players) ? input.players : []).map((p) => getCareerStats(p, input.leagueHistory ?? []));
  }
  for (const [name, make] of Object.entries(errorCases())) golden.errors[name] = captureError(() => rebuildRecordBookV1(make()));
  for (const [name, make] of Object.entries(iterableCases())) golden.iterables[name] = normalizeBook(rebuildRecordBookV1(make()));
  for (let i = 0; i < RANDOM_LEAGUES; i += 1) {
    golden.randomLeagueHashes.push(hashOf(compact(normalizeBook(rebuildRecordBookV1(randomLeague(RANDOM_BASE_SEED + i))))));
  }
  return golden;
}

// Lossless compact encoding: arrays (and keyed maps) of same-shaped plain
// objects become { [$keys,] $cols, $rows } tables (key order preserved via $cols); values JSON cannot
// represent (undefined, NaN, ±Infinity, -0) are tagged instead of being dropped.
function encodeScalar(v) {
  if (v === undefined) return '$undefined';
  if (typeof v === 'number' && !Number.isFinite(v)) return `$number:${String(v)}`;
  if (Object.is(v, -0)) return '$number:-0';
  return v;
}

function isPlainObject(v) {
  return v != null && typeof v === 'object' && !Array.isArray(v);
}

function compact(value) {
  if (Array.isArray(value)) {
    if (value.length >= 2 && value.every(isPlainObject)) {
      const cols = Object.keys(value[0]);
      const sig = cols.join('\u0000');
      if (value.every((o) => Object.keys(o).join('\u0000') === sig)) {
        return { $cols: cols, $rows: value.map((o) => cols.map((c) => compact(o[c]))) };
      }
    }
    return value.map(compact);
  }
  if (isPlainObject(value)) {
    const entries = Object.entries(value);
    if (entries.length >= 2 && entries.every(([, v]) => isPlainObject(v))) {
      const cols = Object.keys(entries[0][1]);
      const sig = cols.join('\u0000');
      if (entries.every(([, v]) => Object.keys(v).join('\u0000') === sig)) {
        return { $keys: entries.map(([k]) => k), $cols: cols, $rows: entries.map(([, v]) => cols.map((c) => compact(v[c]))) };
      }
    }
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = compact(v);
    return out;
  }
  return encodeScalar(value);
}

function serializeGolden(golden) {
  // One entry per line keeps the fixture compact yet diffable.
  const lines = [];
  for (const [section, value] of Object.entries(golden)) {
    if (section === 'randomLeagueHashes') {
      lines.push(`"${section}":${JSON.stringify(value)}`);
      continue;
    }
    const inner = Object.entries(value).map(([k, v]) => `"${k}":${JSON.stringify(compact(v))}`);
    lines.push(`"${section}":{\n${inner.join(',\n')}\n}`);
  }
  return `{\n${lines.join(',\n')}\n}\n`;
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('recordBookV1 career-leader parity', () => {
  it('full record-book output matches the golden fixture captured from the brute-force implementation', async () => {
    await expect(serializeGolden(buildGolden())).toMatchFileSnapshot('./__snapshots__/recordBookV1.careerParity.golden.json');
  });

  it('career leaders match the independent oracle for every deterministic case (all 10 categories, ties, cohorts, retirees, trades, boundary, malformed, ids, empties, duplicates)', () => {
    for (const [name, input] of Object.entries(deterministicCases())) {
      const book = rebuildRecordBookV1(input);
      expect(book.careerLeadersV1, name).toStrictEqual(oCareerLeaders(input.players, input.leagueHistory));
    }
  });

  it('getCareerStats matches the independent oracle per player', () => {
    for (const [name, input] of Object.entries(deterministicCases())) {
      for (const p of Array.isArray(input.players) ? input.players : []) {
        expect(getCareerStats(p, input.leagueHistory ?? []), name).toStrictEqual(oCareerStats(p, input.leagueHistory ?? []));
      }
    }
  });

  it('pins tie order, first-row-wins trades, last-line-wins live duplicates and the season boundary', () => {
    const cases = deterministicCases();
    const ties = rebuildRecordBookV1(cases.ties).careerLeadersV1.rushingYards;
    expect(ties.map((r) => r.playerId)).toStrictEqual(['t0', 't1', 't3', 't2', 't4', 't7', 't9', 't5', 't10', 't8']);
    expect(ties.map((r) => r.value)).toStrictEqual([50, 50, 40, 40, 40, 30, 30, 30, 30, 30]);

    const traded = rebuildRecordBookV1(cases.traded).careerLeadersV1.receivingYards;
    const byId = Object.fromEntries(traded.map((r) => [r.playerId, r]));
    expect(byId.T1.value).toBe(300);
    expect(byId.T2.value).toBe(500);
    expect(byId.T3.value).toBe(10);
    expect(byId.T3.source).toBe('careerStats');
    expect(byId.T4.value).toBe(180); // last live s1 line (80) + first archived s2 row (100)
    expect(byId.T1.source).toBe('careerStats+archiveV1');

    const boundary = Object.fromEntries(rebuildRecordBookV1(cases.boundary).careerLeadersV1.tackles.map((r) => [r.playerId, r.value]));
    // B4 (row without season token) and B5 (empty-string seasonId / season) contribute nothing.
    expect(boundary).toStrictEqual({ B1: 50, B2: 120, B3: 70, B6: 12 });
  });

  it('id matching treats 0, "", null, "null" and number-vs-string ids like the original', () => {
    const input = deterministicCases().idMatching;
    const sacks = rebuildRecordBookV1(input).careerLeadersV1.sacks;
    expect(sacks).toStrictEqual(oCareerLeaders(input.players, input.leagueHistory).sacks);
    expect(sacks.map((r) => [r.playerName, r.value])).toStrictEqual([
      // 0 and '0' rows share season s1 → first row (10) wins; null/undefined ids never match "null".
      ['Seven', 29], ['Seven String', 29], ['Null String', 13], ['Empty', 12], ['Zero', 10], ['Zero String', 10],
    ]);
  });

  it('non-array iterable players behave like the original', () => {
    for (const [name, make] of Object.entries(iterableCases())) {
      const input = make();
      const reference = make();
      expect(rebuildRecordBookV1(input).careerLeadersV1, name).toStrictEqual(oCareerLeaders(reference.players, reference.leagueHistory));
    }
  });

  it('is idempotent and never mutates its inputs', () => {
    for (const [name, input] of Object.entries(deterministicCases())) {
      const before = structuredClone(input);
      const frozen = deepFreeze(input);
      const first = normalizeBook(rebuildRecordBookV1(frozen));
      const second = normalizeBook(rebuildRecordBookV1(frozen));
      expect(second, name).toStrictEqual(first);
      const carried = normalizeBook(rebuildRecordBookV1({ ...frozen, previousRecordBook: first }));
      expect(carried.careerLeadersV1, name).toStrictEqual(first.careerLeadersV1);
      expect(structuredClone(frozen), name).toStrictEqual(before);
    }
  });

  it(`career leaders and getCareerStats match the independent oracle on ${RANDOM_LEAGUES} seeded random leagues`, () => {
    for (let i = 0; i < RANDOM_LEAGUES; i += 1) {
      const input = randomLeague(RANDOM_BASE_SEED + i);
      expect(rebuildRecordBookV1(input).careerLeadersV1, `league ${i}`).toStrictEqual(oCareerLeaders(input.players, input.leagueHistory));
      for (const p of input.players) {
        expect(getCareerStats(p, input.leagueHistory), `league ${i}`).toStrictEqual(oCareerStats(p, input.leagueHistory));
      }
    }
  });
});
