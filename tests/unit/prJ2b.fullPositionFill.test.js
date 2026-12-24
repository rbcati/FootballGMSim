/**
 * PR J2b: fillRosterToMinimumGreedy must not let the price sort push a position
 * group past its roster cap while another group still has a player to sign.
 * Every limit comes from the shared table in positionCaps.js.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  const state = { store: null };
  const mockCache = {
    getMeta: () => state.store.meta,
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
vi.mock('../../src/db/index.js', () => ({ Transactions: { add: () => Promise.resolve() } }));
vi.mock('../../src/core/news-engine.js', () => ({ default: { logTransaction: () => {}, logNews: () => {} } }));

import AiLogic, { buildMinimumRosterContract } from '../../src/core/ai-logic.js';
import { countByPositionGroup, getPositionCaps } from '../../src/core/roster/positionCaps.js';
import { getActiveCapHit } from '../../src/core/contracts/contractObligations.js';

const TEAM = 4;
const CAPS = getPositionCaps('offseason');
const contract = () => ({ baseAnnual: 1, signingBonus: 0, yearsTotal: 2, years: 2, yearsRemaining: 2, restructureCount: 0 });

function add(id, pos, ovr, teamId = null) {
  h.state.store.players.set(id, { id, teamId, pos, ovr, age: 27, status: teamId == null ? 'free_agent' : 'active', contract: contract() });
}

/** Build a roster from a { group: count } plan; returns its size. */
function roster(plan) {
  let n = 0;
  for (const [pos, count] of Object.entries(plan)) for (let i = 0; i < count; i += 1) add(`r${n++}`, pos, 70, TEAM);
  return n;
}

const counts = () => countByPositionGroup(h.mockCache.getPlayersByTeam(TEAM));
const signed = (id) => h.state.store.players.get(id).teamId === TEAM;
const hitOf = (id) => {
  const team = h.state.store.teams.get(TEAM);
  return getActiveCapHit({ contract: buildMinimumRosterContract(h.state.store.players.get(id), team, { year: 2026, capRoom: 200 }) });
};
const fill = (minimum) => AiLogic.fillRosterToMinimumGreedy(TEAM, { minimum, veteranMinimumFallback: true });

beforeEach(() => {
  h.state.store = {
    meta: { userTeamId: 0, economy: { currentSalaryCap: 300 }, currentSeasonId: 's1', currentWeek: 0, year: 2026, phase: 'free_agency' },
    teams: new Map([[TEAM, { id: TEAM, abbr: 'WAS', capTotal: 300, deadCap: 0 }]]),
    players: new Map(),
  };
});

describe('PR J2b: a full position is not shopped while another has a player', () => {
  it('signs the pricier receiver, not a cheaper extra tight end', async () => {
    const size = roster({ QB: 3, RB: 4, WR: 4, TE: CAPS.TE, OL: 9, DL: 8, LB: 6, CB: 5, S: 4, K: 1, P: 1 });
    add('teCheap', 'TE', 76);
    add('wrDear', 'WR', 80);
    expect(hitOf('teCheap')).toBeLessThan(hitOf('wrDear'));
    expect(await fill(size + 1)).toMatchObject({ signed: 1, rosterCount: size + 1 });
    expect(signed('wrDear')).toBe(true);
    expect(signed('teCheap')).toBe(false);
    expect(counts().TE).toBe(CAPS.TE);
  });

  it('counts signings as it goes: tight ends stop at the cap mid-fill', async () => {
    const size = roster({ QB: 3, RB: 4, WR: 4, TE: CAPS.TE - 1, OL: 9, DL: 8, LB: 6, CB: 5, S: 4, K: 1, P: 1 });
    for (let i = 0; i < 4; i += 1) add(`te${i}`, 'TE', 76);
    for (let i = 0; i < 4; i += 1) add(`wr${i}`, 'WR', 80);
    expect(await fill(size + 4)).toMatchObject({ signed: 4, rosterCount: size + 4 });
    expect(counts().TE).toBe(CAPS.TE);
    expect(counts().WR).toBe(4 + 3);
  });

  it('falls back to a full non-specialist group when nobody else is left', async () => {
    const size = roster({ QB: 3, RB: 4, WR: 6, TE: CAPS.TE, OL: 9, DL: 8, LB: 6, CB: 5, S: 4, K: 1 });
    add('teOnly', 'TE', 76);
    expect(await fill(size + 1)).toMatchObject({ signed: 1, rosterCount: size + 1 });
    expect(signed('teOnly')).toBe(true);
  });

  it('never signs a kicker or punter past the cap, even if the roster stays short', async () => {
    const size = roster({ QB: 3, RB: 4, WR: 5, TE: 3, OL: 9, DL: 8, LB: 6, CB: 5, S: 4, K: CAPS.K, P: CAPS.P });
    for (let i = 0; i < 3; i += 1) { add(`k${i}`, 'K', 70 + i); add(`p${i}`, 'P', 70 + i); }
    expect(await fill(size + 1)).toMatchObject({ signed: 0, rosterCount: size });
    expect(counts()).toMatchObject({ K: CAPS.K, P: CAPS.P });
  });

  describe('when every player at a non-full position is too expensive', () => {
    const PLAN = { QB: 3, RB: 4, WR: 4, OL: 9, DL: 8, LB: 6, CB: 5, S: 4 };
    /** Every rostered player costs $1M, so the cap leaves exactly `room` ($M). */
    const leaveRoom = (size, room) => {
      h.state.store.meta.economy.currentSalaryCap = size + room;
      h.state.store.teams.get(TEAM).capTotal = size + room;
    };

    it.each([1, 6])('signs an affordable extra tight end instead of ending short ($%iM room)', async (room) => {
      const size = roster({ ...PLAN, TE: CAPS.TE, K: 1, P: 1 });
      add('teCheap', 'TE', 60);
      add('wrDear', 'WR', 95);
      leaveRoom(size, room);
      expect(hitOf('wrDear')).toBeGreaterThan(room);
      expect(await fill(size + 1)).toMatchObject({ signed: 1, rosterCount: size + 1 });
      expect(signed('teCheap')).toBe(true);
      expect(signed('wrDear')).toBe(false);
      expect(AiLogic.authoritativeCapRoom(TEAM)).toBeGreaterThanOrEqual(-0.01);
    });

    it('still signs the affordable non-full player first, then falls back', async () => {
      const size = roster({ ...PLAN, TE: CAPS.TE, K: 1, P: 1 });
      add('teCheap', 'TE', 74);
      add('wrCheap', 'WR', 60);
      add('wrDear', 'WR', 95);
      leaveRoom(size, 2);
      expect(await fill(size + 1)).toMatchObject({ signed: 1 });
      expect(signed('wrCheap')).toBe(true);
      expect(signed('teCheap')).toBe(false);
      expect(await fill(size + 2)).toMatchObject({ signed: 1, rosterCount: size + 2 });
      expect(signed('teCheap')).toBe(true);
    });

    it('keeps an affordable kicker and punter blocked at the cap', async () => {
      const size = roster({ ...PLAN, TE: 3, K: CAPS.K, P: CAPS.P });
      add('kCheap', 'K', 60);
      add('pCheap', 'P', 60);
      add('wrDear', 'WR', 95);
      leaveRoom(size, 1);
      expect(hitOf('kCheap')).toBeLessThanOrEqual(1);
      expect(hitOf('pCheap')).toBeLessThanOrEqual(1);
      expect(await fill(size + 1)).toMatchObject({ signed: 0, rosterCount: size });
      expect(counts()).toMatchObject({ K: CAPS.K, P: CAPS.P });
    });
  });
});
