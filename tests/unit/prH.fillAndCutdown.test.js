/**
 * PR H: minimum-roster fill and 53-man cut-down honour the shared two-row cap
 * table, count grouped sub-positions, and report impossible cases.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  const state = { store: null, txLog: [] };
  const mockCache = {
    getMeta: () => state.store.meta,
    setMeta: (p) => Object.assign(state.store.meta, p),
    getAllTeams: () => [...state.store.teams.values()],
    getTeam: (id) => state.store.teams.get(id),
    getPlayer: (id) => state.store.players.get(id),
    getPlayersByTeam: (id) => [...state.store.players.values()].filter((p) => p.teamId === id && p.status !== 'free_agent'),
    getAllPlayers: () => [...state.store.players.values()],
    updatePlayer: (id, patch) => { const p = state.store.players.get(id); if (p) Object.assign(p, patch); },
    updateTeam: (id, patch) => { const t = state.store.teams.get(id); if (t) Object.assign(t, patch); },
  };
  return { state, mockCache };
});

vi.mock('../../src/db/cache.js', () => ({ cache: h.mockCache }));
vi.mock('../../src/db/index.js', () => ({ Transactions: { add: (tx) => { h.state.txLog.push(tx); return Promise.resolve(); } } }));
vi.mock('../../src/core/news-engine.js', () => ({ default: { logTransaction: () => {}, logNews: () => {} } }));

import AiLogic from '../../src/core/ai-logic.js';
import { countByPositionGroup, getPositionCaps, POSITION_FLOOR } from '../../src/core/roster/positionCaps.js';

const LIVE_CAP = 300;
const contract = (base = 1) => ({ baseAnnual: base, signingBonus: 0, yearsTotal: 1, years: 1, yearsRemaining: 1, restructureCount: 0 });

let seq = 0;
function addPlayer(teamId, pos, ovr = 60, extra = {}) {
  seq += 1;
  const id = `${teamId ?? 'fa'}-${pos}-${seq}`;
  h.state.store.players.set(id, {
    id, teamId, pos, ovr, potential: ovr, age: 26,
    status: teamId == null ? 'free_agent' : 'active',
    contract: contract(), ...extra,
  });
  return id;
}

/** A balanced roster of `size` players with an explicit K/P count. */
function fillTeam(teamId, { size = 53, k = 1, p = 1, overrides = {} } = {}) {
  const plan = { QB: 2, RB: 3, WR: 5, TE: 3, OL: 8, DL: 8, LB: 6, CB: 5, S: 4, K: k, P: p, ...overrides };
  let n = 0;
  for (const [pos, count] of Object.entries(plan)) for (let i = 0; i < count; i += 1) { addPlayer(teamId, pos, 70 - i); n += 1; }
  const fillers = ['WR', 'DL', 'LB', 'CB', 'OL', 'RB'];
  for (let i = 0; n < size; i += 1, n += 1) addPlayer(teamId, fillers[i % fillers.length], 50);
}

const groupCounts = (teamId) => countByPositionGroup(h.mockCache.getPlayersByTeam(teamId));

beforeEach(() => {
  seq = 0;
  h.state.txLog.length = 0;
  h.state.store = {
    meta: { userTeamId: 0, difficulty: 'Normal', economy: { currentSalaryCap: LIVE_CAP }, currentSeasonId: 's2', currentWeek: 1, year: 2031, phase: 'preseason' },
    teams: new Map([
      [0, { id: 0, abbr: 'USR', capTotal: LIVE_CAP, deadCap: 0 }],
      [1, { id: 1, abbr: 'AI1', capTotal: LIVE_CAP, deadCap: 0 }],
    ]),
    players: new Map(),
  };
});

describe('PR H: 53-man cut-down enforces the regular row', () => {
  it('cuts a 56-man roster carrying 2 K / 2 P to 53/53 with 1 K / 1 P and all floors', async () => {
    fillTeam(1, { size: 56, k: 2, p: 2, overrides: { QB: 3 } });
    expect(h.mockCache.getPlayersByTeam(1)).toHaveLength(56);
    const result = await AiLogic.executeAICutdowns({});
    const counts = groupCounts(1);
    expect(h.mockCache.getPlayersByTeam(1).length).toBeLessThanOrEqual(53);
    expect(counts.K).toBe(1);
    expect(counts.P).toBe(1);
    expect(counts.QB).toBeLessThanOrEqual(3);
    for (const [g, floor] of Object.entries(POSITION_FLOOR)) expect(counts[g] ?? 0, g).toBeGreaterThanOrEqual(floor);
    expect(result.conflicts).toEqual([]);
  });

  it('keeps the BETTER kicker and punter', async () => {
    fillTeam(1, { size: 55, k: 0, p: 0 });
    const goodK = addPlayer(1, 'K', 80);
    const badK = addPlayer(1, 'K', 60);
    const goodP = addPlayer(1, 'P', 78);
    const badP = addPlayer(1, 'P', 58);
    await AiLogic.executeAICutdowns({});
    const live = (id) => h.state.store.players.get(id).teamId === 1;
    expect(live(goodK)).toBe(true);
    expect(live(goodP)).toBe(true);
    expect(live(badK)).toBe(false);
    expect(live(badP)).toBe(false);
  });

  it('trims a spare K/P even when the roster is exactly 53 (the 90-man row must not leak into 53)', async () => {
    fillTeam(1, { size: 53, k: 2, p: 2 });
    await AiLogic.executeAICutdowns({});
    const counts = groupCounts(1);
    expect(counts.K).toBe(1);
    expect(counts.P).toBe(1);
    expect(h.mockCache.getPlayersByTeam(1)).toHaveLength(51);
  });

  it('counts grouped sub-positions toward the OL/DL/S/RB caps', async () => {
    // 12 stored as OT/OG/C (cap 10), 12 as DE/DT/EDGE (cap 10), 6 as FS/SS (cap 5), 5 incl. FB (cap 5).
    const plan = { QB: 3, RB: 2, FB: 3, WR: 7, TE: 4, OT: 5, OG: 4, C: 3, DE: 5, DT: 4, EDGE: 3, LB: 8, CB: 7, FS: 3, SS: 3, K: 1, P: 1 };
    for (const [pos, n] of Object.entries(plan)) for (let i = 0; i < n; i += 1) addPlayer(1, pos, 70 - i);
    const before = h.mockCache.getPlayersByTeam(1).length;
    expect(before).toBeGreaterThan(53);
    await AiLogic.executeAICutdowns({});
    const counts = groupCounts(1);
    const caps = getPositionCaps('regular');
    expect(counts.OL).toBeLessThanOrEqual(caps.OL);
    expect(counts.DL).toBeLessThanOrEqual(caps.DL);
    expect(counts.S).toBeLessThanOrEqual(caps.S);
    expect(counts.RB).toBeLessThanOrEqual(caps.RB);
    expect(h.mockCache.getPlayersByTeam(1).length).toBeLessThanOrEqual(53);
  });

  it('never cuts below a floor: reports a conflict instead', async () => {
    // 60 players, each the sole member of its own (unknown) group: every cut would breach a floor.
    for (let i = 0; i < 60; i += 1) addPlayer(1, `Z${i}`, 60);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const result = await AiLogic.executeAICutdowns({});
    warn.mockRestore();
    expect(h.mockCache.getPlayersByTeam(1)).toHaveLength(60);
    expect(result.conflicts).toHaveLength(1);
    expect(result.conflicts[0]).toMatchObject({ teamId: 1, reason: 'positional_floors_prevent_cut_to_limit' });
  });
});

describe('PR H: minimum fill respects the row for its roster target', () => {
  it('a team with 1 K / 1 P signs no extra K or P', async () => {
    fillTeam(1, { size: 50, k: 1, p: 1 });
    for (let i = 0; i < 6; i += 1) { addPlayer(null, 'K', 90 - i); addPlayer(null, 'P', 88 - i); }
    for (let i = 0; i < 6; i += 1) addPlayer(null, 'WR', 55 - i);
    await AiLogic.fillRosterToMinimumGreedy(1, { minimum: 53, rosterTarget: 'regular' });
    const counts = groupCounts(1);
    expect(counts.K).toBe(1);
    expect(counts.P).toBe(1);
    expect(h.mockCache.getPlayersByTeam(1)).toHaveLength(53);
  });

  it('a team with 0 K signs exactly one K', async () => {
    fillTeam(1, { size: 52, k: 0, p: 1 });
    for (let i = 0; i < 5; i += 1) addPlayer(null, 'K', 55 - i); // league-minimum kickers
    for (let i = 0; i < 5; i += 1) addPlayer(null, 'WR', 60 - i);
    await AiLogic.fillRosterToMinimumGreedy(1, { minimum: 53 });
    expect(groupCounts(1).K).toBe(1);
    expect(h.mockCache.getPlayersByTeam(1)).toHaveLength(53);
  });

  it('1 K / 1 P is a 53-man limit only: the 90-man row still allows a second K before the cut', async () => {
    fillTeam(1, { size: 52, k: 1, p: 1, overrides: { WR: 0, DL: 0, LB: 0, CB: 0, OL: 0, RB: 0, TE: 0, S: 0, QB: 0 } });
    // roster is all K/P-light fillers; the only free agent left is a K
    const kId = addPlayer(null, 'K', 70);
    await AiLogic.fillRosterToMinimumGreedy(1, { minimum: 53, rosterTarget: 'offseason' });
    expect(h.state.store.players.get(kId).teamId).toBe(1);
    expect(groupCounts(1).K).toBe(2);
  });

  it('after the cut (regular row) the same lone K is refused', async () => {
    fillTeam(1, { size: 52, k: 1, p: 1, overrides: { WR: 0, DL: 0, LB: 0, CB: 0, OL: 0, RB: 0, TE: 0, S: 0, QB: 0 } });
    const kId = addPlayer(null, 'K', 70);
    await AiLogic.fillRosterToMinimumGreedy(1, { minimum: 53, rosterTarget: 'regular' });
    expect(h.state.store.players.get(kId).teamId).toBeNull();
    expect(groupCounts(1).K).toBe(1);
  });

  it('never grows the offseason row past 2 K / 2 P', async () => {
    fillTeam(1, { size: 48, k: 2, p: 2 });
    for (let i = 0; i < 6; i += 1) { addPlayer(null, 'K', 90); addPlayer(null, 'P', 90); }
    for (let i = 0; i < 8; i += 1) addPlayer(null, 'WR', 50);
    await AiLogic.fillRosterToMinimumGreedy(1, { minimum: 53, rosterTarget: 'offseason' });
    const counts = groupCounts(1);
    expect(counts.K).toBe(2);
    expect(counts.P).toBe(2);
  });

  it('counts a stored OT/OG/C as OL when it checks the cap', async () => {
    // 16 stored sub-position linemen = the offseason OL cap; a fresh OL must not be preferred over a WR
    fillTeam(1, { size: 36, overrides: { OL: 0 } });
    for (const pos of ['OT', 'OG', 'C']) for (let i = 0; i < 6; i += 1) addPlayer(1, pos, 65 - i);
    const olFa = addPlayer(null, 'OL', 95);
    const wrFa = addPlayer(null, 'WR', 50);
    addPlayer(null, 'WR', 49);
    await AiLogic.fillRosterToMinimumGreedy(1, { minimum: h.mockCache.getPlayersByTeam(1).length + 1, rosterTarget: 'offseason' });
    expect(groupCounts(1).OL).toBe(18);
    // 18 > cap 16: the capped group is shopped last, so the WR is signed first
    expect(h.state.store.players.get(wrFa).teamId).toBe(1);
    expect(h.state.store.players.get(olFa).teamId).toBeNull();
  });
});
