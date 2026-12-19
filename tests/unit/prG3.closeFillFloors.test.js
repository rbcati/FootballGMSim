/**
 * PR G3 — floor-first pass at free-agency close
 * (fillAiPositionalFloorsAtFreeAgencyClose in the worker) and the two
 * default-off fillRosterToMinimumGreedy parameters it uses (positionGroups,
 * reserveSlots). Mocked cache; no IndexedDB.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';

const h = vi.hoisted(() => {
  const state = { store: { meta: {}, teams: new Map(), players: new Map() }, txLog: [] };
  const mockCache = {
    getMeta: () => state.store.meta,
    setMeta: (p) => Object.assign(state.store.meta, p),
    getAllTeams: () => [...state.store.teams.values()],
    getTeam: (id) => state.store.teams.get(id) ?? null,
    getPlayer: (id) => state.store.players.get(String(id)) ?? null,
    getPlayersByTeam: (id) => [...state.store.players.values()].filter((p) => p.teamId != null && Number(p.teamId) === Number(id) && p.status !== 'free_agent'),
    getAllPlayers: () => [...state.store.players.values()],
    updatePlayer: (id, patch) => { const p = state.store.players.get(String(id)); if (p) Object.assign(p, patch); },
    updateTeam: (id, patch) => { const t = state.store.teams.get(id); if (t) Object.assign(t, patch); },
  };
  // The worker module registers self.onmessage on import.
  if (!globalThis.self) globalThis.self = { postMessage: () => {}, onmessage: null };
  return { state, mockCache };
});

vi.mock('../../src/db/cache.js', async (importOriginal) => ({ ...(await importOriginal()), cache: h.mockCache }));
vi.mock('../../src/db/index.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, Transactions: { ...actual.Transactions, add: (tx) => { h.state.txLog.push(tx); return Promise.resolve(); } } };
});
vi.mock('../../src/core/news-engine.js', () => ({ default: { logTransaction: () => {}, logNews: () => {} } }));
vi.mock('../../src/core/roster/positionCaps.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, getPositionCaps: vi.fn(actual.getPositionCaps) };
});

import AiLogic from '../../src/core/ai-logic.js';
import * as positionCaps from '../../src/core/roster/positionCaps.js';
import { fillAiPositionalFloorsAtFreeAgencyClose } from '../../src/worker/worker.js';

const CAP = 200;
const USER = 0;
// One body per group meets every floor except QB (2), WR (3), OL (5), DL (4), LB (3), RB/CB/S (2).
const FULL_FLOOR = { QB: 2, RB: 2, WR: 3, TE: 1, OL: 5, DL: 4, LB: 3, CB: 2, S: 2, K: 1, P: 1 };
const POS_CODE = { OL: 'OT', DL: 'DE' };
const contract = (base, years = 2) => ({ baseAnnual: base, signingBonus: 0, yearsTotal: years, years, yearsRemaining: years, restructureCount: 0 });

let seq = 0;
function player(teamId, pos, { ovr = 70, base = 1, age = 27, status } = {}) {
  seq += 1;
  return { id: `p${seq}`, teamId, pos, ovr, age, status: status ?? (teamId == null ? 'free_agent' : 'active'), contract: contract(base) };
}

/** A team meeting every floor, minus `missing` (group -> bodies short), padded with LBs to `size`. */
function teamRoster(teamId, { missing = {}, size = 46, base = 1, extra = [] } = {}) {
  const rows = [];
  for (const [group, floor] of Object.entries(FULL_FLOOR)) {
    for (let i = 0; i < floor - (missing[group] ?? 0); i += 1) rows.push(player(teamId, POS_CODE[group] ?? group, { base }));
  }
  for (const p of extra) rows.push({ ...p, teamId });
  while (rows.length < size) rows.push(player(teamId, 'LB', { base }));
  return rows;
}

function store({ teams, freeAgents = [], userRoster = null }) {
  const teamMap = new Map();
  const players = new Map();
  teamMap.set(USER, { id: USER, abbr: 'USR', capTotal: CAP, capRoom: 100, deadCap: 0, wins: 9, losses: 8 });
  for (const p of userRoster ?? teamRoster(USER, { size: 53 })) players.set(p.id, p);
  for (const t of teams) {
    teamMap.set(t.id, { id: t.id, abbr: t.abbr ?? `T${t.id}`, capTotal: CAP, deadCap: 0, wins: t.wins ?? 8, losses: t.losses ?? 9, capRoom: 0 });
    for (const p of t.roster) players.set(p.id, p);
  }
  for (const p of freeAgents) players.set(p.id, p);
  const s = { meta: { userTeamId: USER, economy: { currentSalaryCap: CAP }, currentSeasonId: 's1', currentWeek: 0, year: 2026, phase: 'free_agency' }, teams: teamMap, players };
  h.state.store = s;
  for (const t of teams) AiLogic.updateTeamCap(t.id);
  return s;
}

/** Roster salary that leaves `room` $M of player cap for `size` bodies at `base` each. */
const baseForRoom = (size, room) => (CAP - room) / size;
const rosterOf = (id) => h.mockCache.getPlayersByTeam(id);
const countOf = (id, group) => positionCaps.countByPositionGroup(rosterOf(id))[group] ?? 0;
const fa = (pos, opts) => player(null, pos, opts);

beforeEach(() => {
  seq = 0;
  h.state.txLog.length = 0;
  positionCaps.getPositionCaps.mockClear();
});
afterEach(() => { delete globalThis.__FOOTBALL_GM_LITE_BATCH_SIM__; });

describe('PR G3 floor-first pass at free-agency close', () => {
  it('1. never signs onto the user team, even in a headless batch sim', async () => {
    globalThis.__FOOTBALL_GM_LITE_BATCH_SIM__ = true;
    const userRoster = teamRoster(USER, { missing: { K: 1 }, size: 46 });
    store({ teams: [{ id: 1, roster: teamRoster(1, { base: baseForRoom(46, 40) }) }], freeAgents: [fa('K', { ovr: 70 }), fa('K', { ovr: 68 })], userRoster });
    const before = rosterOf(USER).map((p) => p.id).sort();
    const report = await fillAiPositionalFloorsAtFreeAgencyClose({ transactionSink: [] });
    expect(rosterOf(USER).map((p) => p.id).sort()).toEqual(before);
    expect(countOf(USER, 'K')).toBe(0);
    expect(report.signed).toEqual([]);
    expect(report.unfilled.some((row) => Number(row.teamId) === USER)).toBe(false);
  });

  it('2. floor priority beats team-id order; reads QB 2 and K/P 1 from POSITION_FLOOR', async () => {
    expect(positionCaps.POSITION_FLOOR.QB).toBe(2);
    expect(positionCaps.POSITION_FLOOR.K).toBe(1);
    expect(positionCaps.POSITION_FLOOR.P).toBe(1);
    const base = baseForRoom(46, 40);
    store({
      teams: [
        // Team 1 is AT its QB floor (2) and would win a team-id-order fill.
        { id: 1, roster: teamRoster(1, { base }) },
        { id: 30, roster: teamRoster(30, { missing: { QB: 1 }, base }) },
        { id: 31, roster: teamRoster(31, { missing: { QB: 2 }, base }) },
        { id: 32, roster: teamRoster(32, { missing: { K: 1 }, base }) },
      ],
      freeAgents: [fa('QB', { ovr: 66 }), fa('QB', { ovr: 65 }), fa('QB', { ovr: 64 }), fa('K', { ovr: 70 }), fa('K', { ovr: 69 }), fa('K', { ovr: 68 })],
    });
    const report = await fillAiPositionalFloorsAtFreeAgencyClose({ transactionSink: [] });
    expect(countOf(1, 'QB')).toBe(2); // untouched: already at floor
    expect(countOf(30, 'QB')).toBe(2);
    expect(countOf(31, 'QB')).toBe(2); // QB floor is 2, not 1
    expect(countOf(32, 'K')).toBe(1); // K floor is 1: three in the pool, one signed
    expect(report.signed.filter((s) => Number(s.teamId) === 1)).toEqual([]);
    expect(report.unfilled).toEqual([]);
  });

  it('3. round robin: two QB0 teams and two QBs get one each, not two for the lower id', async () => {
    const base = baseForRoom(46, 40);
    store({
      teams: [
        { id: 1, roster: teamRoster(1, { missing: { QB: 2 }, base }) },
        { id: 2, roster: teamRoster(2, { missing: { QB: 2 }, base }) },
      ],
      freeAgents: [fa('QB', { ovr: 66 }), fa('QB', { ovr: 65 })],
    });
    const report = await fillAiPositionalFloorsAtFreeAgencyClose({ transactionSink: [] });
    expect(countOf(1, 'QB')).toBe(1);
    expect(countOf(2, 'QB')).toBe(1);
    expect(report.signed.map((s) => s.round)).toEqual([1, 1]);
    expect(report.unfilled.map((r) => `${r.teamId}:${r.group}${r.have}:${r.reason}`).sort()).toEqual(['1:QB1:empty_pool', '2:QB1:empty_pool']);
  });

  it('4. a K0 team signs a market-priced K before cheaper WRs when the 53-slot reserve allows it', async () => {
    const make = () => store({
      teams: [{ id: 1, roster: teamRoster(1, { missing: { K: 1 }, size: 40, base: baseForRoom(40, 20) }) }],
      freeAgents: [fa('K', { ovr: 86, age: 28 }), ...Array.from({ length: 10 }, (_, i) => fa('WR', { ovr: 60 + i }))],
    });
    make();
    // The count fill (no new params) buys the cheap WRs and never the K.
    await AiLogic.fillRosterToMinimumGreedy(1, { minimum: 46, transactionSink: [], veteranMinimumFallback: true });
    expect(countOf(1, 'K')).toBe(0);
    make();
    const sink = [];
    const report = await fillAiPositionalFloorsAtFreeAgencyClose({ transactionSink: sink });
    expect(countOf(1, 'K')).toBe(1);
    expect(countOf(1, 'WR')).toBe(3);
    const k = rosterOf(1).find((p) => p.pos === 'K');
    const hit = Number(k.contract.baseAnnual);
    expect(hit).toBeGreaterThan(0.8); // above the league minimum
    expect(report.signed).toEqual([{ teamId: 1, playerId: k.id, group: 'K', round: 1 }]);
    expect(sink).toHaveLength(1);
    expect(sink[0].details.source).toBe('ai_close_fill_floor');
    // 53-slot reserve kept: the league minimum for every other open slot.
    expect(AiLogic.authoritativeCapRoom(1)).toBeGreaterThanOrEqual((53 - 41) * 0.8 - 0.01);
  });

  it('5. empty pool: records empty_pool and generates nobody', async () => {
    store({ teams: [{ id: 1, roster: teamRoster(1, { missing: { K: 1, P: 1 }, base: baseForRoom(46, 40) }) }], freeAgents: [fa('WR'), fa('LB')] });
    const playersBefore = h.mockCache.getAllPlayers().length;
    const report = await fillAiPositionalFloorsAtFreeAgencyClose({ transactionSink: [] });
    expect(h.mockCache.getAllPlayers().length).toBe(playersBefore);
    expect(report.signed).toEqual([]);
    expect(report.unfilled.map((r) => `${r.group}:${r.reason}`).sort()).toEqual(['K:empty_pool', 'P:empty_pool']);
  });

  it('6. cap: refuses a K the 53-slot reserve cannot carry; cap room never goes negative', async () => {
    // 46 bodies: reserve after signing = 6 x $0.8M = $4.8M. Room $5.2M leaves
    // $0.4M — below the minimum, so no K (all >= 75 OVR, no minimum deal) fits.
    store({
      teams: [
        { id: 1, roster: teamRoster(1, { missing: { K: 1 }, base: baseForRoom(46, 5.2) }) },
        { id: 2, roster: teamRoster(2, { missing: { P: 1 }, base: baseForRoom(46, 0.5) }) },
      ],
      freeAgents: [fa('K', { ovr: 88, age: 28 }), fa('K', { ovr: 84, age: 29 }), fa('P', { ovr: 85, age: 28 })],
    });
    const sink = [];
    const report = await fillAiPositionalFloorsAtFreeAgencyClose({ transactionSink: sink });
    expect(sink).toEqual([]);
    expect(countOf(1, 'K')).toBe(0);
    expect(report.unfilled.map((r) => `${r.teamId}:${r.group}:${r.reason}`).sort()).toEqual(['1:K:cap', '2:P:cap']);
    expect(AiLogic.authoritativeCapRoom(1)).toBeGreaterThanOrEqual(-0.01);
    expect(AiLogic.authoritativeCapRoom(2)).toBeGreaterThanOrEqual(-0.01);
  });

  it('7. roster_90 and offseason_cap refusals', async () => {
    store({
      teams: [
        { id: 1, roster: teamRoster(1, { missing: { K: 1 }, size: 90, base: 0.8 }) },
        { id: 2, roster: teamRoster(2, { missing: { P: 1 }, base: baseForRoom(46, 40) }) },
      ],
      freeAgents: [fa('K', { ovr: 70 }), fa('P', { ovr: 70 })],
    });
    const actual = await vi.importActual('../../src/core/roster/positionCaps.js');
    // A (hypothetical) 'offseason' row with no punter room must refuse, not sign.
    positionCaps.getPositionCaps.mockImplementation((target) => (target === 'offseason'
      ? { ...actual.getPositionCaps('offseason'), P: 0 }
      : actual.getPositionCaps(target)));
    try {
      const report = await fillAiPositionalFloorsAtFreeAgencyClose({ transactionSink: [] });
      expect(report.signed).toEqual([]);
      expect(report.unfilled.map((r) => `${r.teamId}:${r.group}:${r.reason}`).sort()).toEqual(['1:K:roster_90', '2:P:offseason_cap']);
      expect(rosterOf(1)).toHaveLength(90);
    } finally {
      positionCaps.getPositionCaps.mockImplementation(actual.getPositionCaps);
    }
  });

  it('8. never signs above POSITION_FLOOR and never reads the regular-season cap row', async () => {
    const base = baseForRoom(46, 60);
    store({
      teams: [
        { id: 1, roster: teamRoster(1, { base }) }, // every floor met
        { id: 2, roster: teamRoster(2, { missing: { K: 1, QB: 1, OL: 2 }, base }) },
      ],
      freeAgents: [
        ...Array.from({ length: 4 }, (_, i) => fa('K', { ovr: 60 + i })),
        ...Array.from({ length: 4 }, (_, i) => fa('QB', { ovr: 60 + i })),
        ...Array.from({ length: 6 }, (_, i) => fa('OT', { ovr: 60 + i })),
      ],
    });
    const report = await fillAiPositionalFloorsAtFreeAgencyClose({ transactionSink: [] });
    expect(report.signed.filter((s) => Number(s.teamId) === 1)).toEqual([]);
    expect([countOf(2, 'K'), countOf(2, 'QB'), countOf(2, 'OL')]).toEqual([1, 2, 5]);
    expect(report.signed).toHaveLength(4);
    const reads = positionCaps.getPositionCaps.mock.calls.map(([target]) => target);
    expect(reads.filter((t) => t === 'regular')).toHaveLength(0);
    expect(reads.filter((t) => t === 'offseason').length).toBeGreaterThan(0);
  });

  it('9. OL counts OT/OG/C through positionCaps normalization; new code never uses the marketRealism normalizer', async () => {
    const base = baseForRoom(46, 40);
    const ol = (teamId, codes) => codes.map((pos) => player(teamId, pos, { base }));
    store({
      teams: [
        { id: 1, roster: teamRoster(1, { missing: { OL: 5 }, base, extra: ol(1, ['OT', 'OG', 'C', 'LT', 'RG']) }) },
        { id: 2, roster: teamRoster(2, { missing: { OL: 5 }, base, extra: ol(2, ['OT', 'OG', 'C', 'G']) }) },
      ],
      freeAgents: [fa('C', { ovr: 66 }), fa('OG', { ovr: 65 })],
    });
    const report = await fillAiPositionalFloorsAtFreeAgencyClose({ transactionSink: [] });
    expect(countOf(1, 'OL')).toBe(5);
    expect(countOf(2, 'OL')).toBe(5);
    expect(report.signed.map((s) => `${s.teamId}:${s.group}`)).toEqual(['2:OL']);

    const src = readFileSync(new URL('../../src/worker/worker.js', import.meta.url), 'utf8');
    const start = src.indexOf('// ── AI positional floors at free-agency close (PR G3)');
    const end = src.indexOf('// ── Handler: ADVANCE_FREE_AGENCY_DAY');
    expect(start).toBeGreaterThan(0);
    const block = src.slice(start, end);
    expect(block).not.toMatch(/marketRealism/);
    expect(block).not.toMatch(/getPositionCaps\('regular'\)/);
    expect(block).toMatch(/getPositionCaps\('offseason'\)/);
    expect(src).toMatch(/import \{[^}]*\bnormalizePositionGroup as normalizeRosterGroup\b[^}]*\bgetPositionCaps\b[^}]*\} from '\.\.\/core\/roster\/positionCaps\.js';/);
    expect(src).not.toMatch(/import \{[^}]*normalizePositionGroup[^}]*\} from '\.\.\/core\/marketRealismModel\.js'/);
  });

  it('10. fillRosterToMinimumGreedy is unchanged when the new parameters are omitted', async () => {
    const make = () => store({
      teams: [{ id: 4, roster: teamRoster(4, { missing: { K: 1, QB: 1 }, size: 39, base: baseForRoom(39, 22) }) }],
      freeAgents: [
        fa('K', { ovr: 86, age: 28 }), fa('QB', { ovr: 80, age: 30 }),
        ...Array.from({ length: 30 }, (_, i) => fa(['WR', 'RB', 'TE', 'CB', 'S', 'LB', 'DE', 'OT'][i % 8], { ovr: 55 + (i % 30), age: 24 + (i % 9) })),
      ],
    });
    const run = async (opts) => {
      seq = 0;
      make();
      const sink = [];
      const result = await AiLogic.fillRosterToMinimumGreedy(4, { minimum: 46, transactionSink: sink, veteranMinimumFallback: true, ...opts });
      return { result, signed: sink.map((tx) => [tx.playerId, tx.details.contract.baseAnnual, tx.details.contract.years]) };
    };
    const omitted = await run({});
    expect(await run({ positionGroups: null, reserveSlots: null })).toEqual(omitted);
    expect(await run({ positionGroups: [], reserveSlots: undefined })).toEqual(omitted);
    expect(omitted.result.signed).toBe(7);

    // With them: only the requested group, and only while the reserve holds.
    const kOnly = await run({ minimum: 40, positionGroups: ['K'], reserveSlots: 53 - 40 });
    expect(kOnly.result.signed).toBe(1);
    expect(h.state.store.players.get(kOnly.signed[0][0]).pos).toBe('K');
    const tooTight = await run({ minimum: 40, positionGroups: ['K'], reserveSlots: 40 });
    expect(tooTight.result.signed).toBe(0);
  });
});
