/**
 * PR G2 — AI free-agency acceptance (AiLogic.processFreeAgencyDay / evaluateOffers)
 * against an in-memory cache that mutates records like the real one.
 *
 *   - fall-through: a top bidder that fails the cap or roster check is skipped
 *     for the next acceptable bidder; every rejected offer is persisted off the
 *     player (cache.updatePlayer), so it cannot loop into the next FA day;
 *   - spendable cap: the bid gate's AiLogic.aiFaSpendableCap is the acceptance
 *     gate's existing full 53-man reserve (neither expanded nor shrunk);
 *   - offseason roster guard on multi-win days (90-man, hard 'offseason' caps,
 *     never the 'regular' row);
 *   - an over-cap team is rejected and recorded, never cut.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const store = { players: new Map(), teams: new Map(), meta: {} };

const mockCache = {
  getTeam: (id) => store.teams.get(Number(id)) ?? null,
  getAllTeams: () => [...store.teams.values()],
  getPlayer: (id) => store.players.get(String(id)) ?? null,
  getAllPlayers: () => [...store.players.values()],
  getPlayersByTeam: (id) => [...store.players.values()].filter((p) => p.teamId != null && Number(p.teamId) === Number(id)),
  updatePlayer: vi.fn((id, patch) => { const p = store.players.get(String(id)); if (p) Object.assign(p, patch); }),
  updateTeam: (id, patch) => { const t = store.teams.get(Number(id)); if (t) Object.assign(t, patch); },
  getMeta: () => store.meta,
  setMeta: (patch) => { store.meta = { ...store.meta, ...patch }; },
};

vi.mock('../../src/db/cache.js', () => ({ cache: mockCache }));
vi.mock('../../src/db/index.js', () => ({ Transactions: { add: vi.fn(), addBulk: vi.fn() } }));
vi.mock('../../src/core/news-engine.js', () => ({ default: { logTransaction: vi.fn(), logNews: vi.fn() } }));
vi.mock('../../src/core/scheme-core.js', () => ({
  calculateLegacyOffensiveSchemeFit: vi.fn(() => 60),
  calculateLegacyDefensiveSchemeFit: vi.fn(() => 60),
}));
// Fixed ask (10 × 3 + 3 bonus = 33 total) and a score that ranks richer offers first.
vi.mock('../../src/core/contract-market.js', () => ({
  buildContractProfile: vi.fn(() => ({})),
  buildDemandFromProfile: vi.fn(() => ({ baseAnnual: 10, yearsTotal: 3, years: 3, signingBonus: 3, willingness: 0.5 })),
  computeMarketHeat: vi.fn(() => 1),
  scoreOffer: vi.fn((player, offer) => Number(offer?.contract?.baseAnnual ?? 0)),
  inferTeamDirection: vi.fn(() => 'neutral'),
  buildDecisionTiming: vi.fn(() => ({ resolveNow: true, atWaitCap: false })),
}));
vi.mock('../../src/core/teamContext/negotiationContext.js', () => ({ getTeamContextForNegotiation: vi.fn(() => ({})) }));
vi.mock('../../src/core/contracts/negotiation.js', () => ({ evaluateContractOffer: vi.fn(() => ({ score: 50 })) }));
vi.mock('../../src/core/roster/positionCaps.js', async () => {
  const actual = await vi.importActual('../../src/core/roster/positionCaps.js');
  return { ...actual, getPositionCaps: vi.fn(actual.getPositionCaps) };
});

const { default: AiLogic } = await import('../../src/core/ai-logic.js');
const positionCaps = await import('../../src/core/roster/positionCaps.js');
const { createPendingOffer } = await import('../../src/core/freeAgency/pendingOffers.js');

const USER = 0;
const CAP = 200;
let seq = 0;

function contract(baseAnnual, yearsTotal = 3, signingBonus = 0) {
  return { baseAnnual, yearsTotal, years: yearsTotal, signingBonus };
}
/** A rostered player costing `hit` per year (2 years left). */
function rostered(teamId, pos, hit) {
  seq += 1;
  return { id: `r${seq}`, teamId, pos, ovr: 60, age: 26, status: 'active', contract: { baseAnnual: hit, years: 2, yearsTotal: 2, signingBonus: 0 } };
}
/** Fill a team to `size` players whose cap hits leave exactly `room` under CAP. */
function addTeam(id, { size = 53, room = 30, pos = null } = {}) {
  store.teams.set(id, { id, name: `T${id}`, abbr: `T${id}`, capTotal: CAP, deadCap: 0, wins: 9, losses: 8 });
  const groups = ['WR', 'LB', 'CB', 'OL', 'DL', 'RB', 'TE', 'S'];
  const each = (CAP - room) / size;
  for (let i = 0; i < size; i += 1) {
    const p = rostered(id, pos ?? groups[i % groups.length], each);
    store.players.set(p.id, p);
  }
  AiLogic.updateTeamCap(id);
}
function addFa(id, pos, offers) {
  const p = { id, name: `FA ${id}`, pos, ovr: 80, age: 26, status: 'free_agent', teamId: null, contract: contract(1, 1), offers };
  store.players.set(id, p);
  return p;
}
const offer = (teamId, c) => ({ teamId, teamName: `T${teamId}`, contract: c });

beforeEach(() => {
  store.players.clear();
  store.teams.clear();
  store.meta = { phase: 'free_agency', userTeamId: USER, year: 2026, currentSeasonId: 's1', currentWeek: 1, freeAgencyState: { day: 2, maxDays: 5 }, pendingOffers: [] };
  mockCache.updatePlayer.mockClear();
  positionCaps.getPositionCaps.mockClear();
  seq = 0;
  store.teams.set(USER, { id: USER, name: 'User', capTotal: CAP, capRoom: 100, deadCap: 0 });
});

describe('spendable cap: bid gate = acceptance gate', () => {
  it('aiFaSpendableCap is the acceptance gate\'s existing full 53-man reserve formula', () => {
    addTeam(1, { size: 45, room: 30 });
    const team = mockCache.getTeam(1);
    const room = Math.min(Number(team.capRoom), AiLogic.authoritativeCapRoom(1));
    const fullReserve = AiLogic.rosterFloorCapReserve(45 + 1, team.capRoom, { capAtHalfRoom: false });
    expect(fullReserve).toBeGreaterThan(0);
    expect(AiLogic.aiFaSpendableCap(1)).toBeCloseTo(room - fullReserve, 9);
    // Neither the half-room (old bid-gate) reserve nor anything larger.
    const halfReserve = AiLogic.rosterFloorCapReserve(46, team.capRoom);
    expect(AiLogic.aiFaSpendableCap(1)).toBeLessThanOrEqual(room - halfReserve + 1e-9);
    // This pass's bids count as filled slots plus reserved cap, nothing else.
    expect(AiLogic.aiFaSpendableCap(1, { pendingRosterAdds: 2, pendingCapReserved: 5 }))
      .toBeCloseTo(room - 5 - AiLogic.rosterFloorCapReserve(48, team.capRoom, { capAtHalfRoom: false }), 9);
  });

  it('an offer whose cap hit equals spendable cap is accepted; 0.2 more is rejected', async () => {
    addTeam(1, { size: 50, room: 20 });
    const spendable = AiLogic.aiFaSpendableCap(1);
    const fits = Math.floor(spendable * 10) / 10;
    addFa('a', 'WR', [offer(1, contract(fits, 3, 0))]);
    const ok = await AiLogic.processFreeAgencyDay(2);
    expect(ok.signed).toEqual([{ playerId: 'a', teamId: 1, day: 2 }]);

    store.players.clear(); store.teams.delete(1); seq = 0;
    addTeam(1, { size: 50, room: 20 });
    addFa('b', 'WR', [offer(1, contract(Math.round((AiLogic.aiFaSpendableCap(1) + 0.2) * 10) / 10, 3, 0))]);
    const no = await AiLogic.processFreeAgencyDay(2);
    expect(no.signed).toEqual([]);
    expect(no.rejected).toEqual([{ playerId: 'b', teamId: 1, reason: 'cap', day: 2 }]);
  });

  it('both gates call the same helper in source', async () => {
    const { readFileSync } = await import('node:fs');
    const worker = readFileSync(new URL('../../src/worker/worker.js', import.meta.url), 'utf8');
    const inject = worker.slice(worker.indexOf('async function injectAIFaBids('), worker.indexOf('function emitFaCompetitionEvents('));
    expect(inject).toContain('AiLogic.aiFaSpendableCap(teamId, {');
    expect(inject).not.toContain('rosterFloorCapReserve(');
    const ai = readFileSync(new URL('../../src/core/ai-logic.js', import.meta.url), 'utf8');
    const proc = ai.slice(ai.indexOf('static async processFreeAgencyDay('), ai.indexOf('static evaluateOffers('));
    expect(proc).toContain('AiLogic.aiFaSpendableCap(teamId) - capHit < -0.001');
  });
});

describe('acceptance fall-through + persisted rejection', () => {
  it('top bidder fails cap → the next valid bidder signs; the failed offer is persisted off the player', async () => {
    addTeam(1, { size: 50, room: 4 });   // cannot pay 12
    addTeam(2, { size: 50, room: 40 });  // can pay 11
    const p = addFa('fa1', 'WR', [offer(1, contract(12, 3, 3)), offer(2, contract(11, 3, 3))]);
    const summary = await AiLogic.processFreeAgencyDay(2);
    expect(summary.rejected).toEqual([{ playerId: 'fa1', teamId: 1, reason: 'cap', day: 2 }]);
    expect(summary.signed).toEqual([{ playerId: 'fa1', teamId: 2, day: 2 }]);
    expect(p.teamId).toBe(2);
    expect(mockCache.updatePlayer).toHaveBeenCalledWith('fa1', { offers: [expect.objectContaining({ teamId: 2 })] });
  });

  it('a weak lower bid is never fallen through to', async () => {
    addTeam(1, { size: 50, room: 4 });
    addTeam(2, { size: 50, room: 40 });
    // Day-2 ask: 9.4 × 3 + 2.8 = 31.0 → floor 0.6804 × 31.0 ≈ 21.1; team 2 offers 6 × 3 = 18.
    const p = addFa('fa1', 'WR', [offer(1, contract(12, 3, 3)), offer(2, contract(6, 3, 0))]);
    const summary = await AiLogic.processFreeAgencyDay(2);
    expect(summary.signed).toEqual([]);
    expect(p.status).toBe('free_agent');
    expect(p.offers.map((o) => o.teamId)).toEqual([2]);
  });

  it('rejected bids never loop into the next FA day', async () => {
    addTeam(1, { size: 50, room: 4 });
    addTeam(2, { size: 50, room: 5 });
    const p = addFa('fa1', 'WR', [offer(1, contract(12, 3, 3)), offer(2, contract(11, 3, 3))]);
    const day2 = await AiLogic.processFreeAgencyDay(2);
    expect(day2.rejected.map((r) => r.teamId)).toEqual([1, 2]);
    expect(store.players.get('fa1').offers).toEqual([]); // persisted, not a local copy
    store.meta.freeAgencyState.day = 3;
    const day3 = await AiLogic.processFreeAgencyDay(3);
    expect(day3.rejected).toEqual([]);
    expect(day3.signed).toEqual([]);
    expect(p.status).toBe('free_agent');
  });
});

describe('offseason roster guard at acceptance', () => {
  it('a 90-man team is skipped (roster_limit); the next bidder signs', async () => {
    addTeam(1, { size: 90, room: 60 });
    addTeam(2, { size: 50, room: 60 });
    addFa('fa1', 'WR', [offer(1, contract(12, 3, 3)), offer(2, contract(11, 3, 3))]);
    const s = await AiLogic.processFreeAgencyDay(2);
    expect(s.rejected).toEqual([{ playerId: 'fa1', teamId: 1, reason: 'roster_limit', day: 2 }]);
    expect(s.signed[0].teamId).toBe(2);
  });

  it('a third kicker is refused; a second kicker is allowed (offseason row, never regular)', async () => {
    addTeam(1, { size: 50, room: 60 });
    addTeam(2, { size: 50, room: 60 });
    for (const pl of [rostered(1, 'K', 1), rostered(1, 'K', 1), rostered(2, 'K', 1)]) store.players.set(pl.id, pl);
    AiLogic.updateTeamCap(1); AiLogic.updateTeamCap(2);
    addFa('k1', 'K', [offer(1, contract(12, 3, 3)), offer(2, contract(11, 3, 3))]);
    const s = await AiLogic.processFreeAgencyDay(2);
    expect(s.rejected).toEqual([{ playerId: 'k1', teamId: 1, reason: 'position_cap', day: 2 }]);
    expect(s.signed).toEqual([{ playerId: 'k1', teamId: 2, day: 2 }]);
    expect(mockCache.getPlayersByTeam(2).filter((pl) => pl.pos === 'K')).toHaveLength(2);
    expect(positionCaps.getPositionCaps.mock.calls.every(([t]) => t === 'offseason')).toBe(true);
    expect(positionCaps.getPositionCaps).toHaveBeenCalled();
  });

  it('multi-win day: a team at 89 wins only one of two bids (90-man) and the other falls through', async () => {
    addTeam(1, { size: 89, room: 80 });
    addTeam(2, { size: 50, room: 80 });
    // QB / K: groups the 89-man fixture holds none of, so only the 90-man limit binds.
    addFa('a', 'QB', [offer(1, contract(12, 3, 3)), offer(2, contract(11, 3, 3))]);
    addFa('b', 'K', [offer(1, contract(12, 3, 3)), offer(2, contract(11, 3, 3))]);
    const s = await AiLogic.processFreeAgencyDay(2);
    expect(s.signed).toEqual([{ playerId: 'a', teamId: 1, day: 2 }, { playerId: 'b', teamId: 2, day: 2 }]);
    expect(s.rejected).toEqual([{ playerId: 'b', teamId: 1, reason: 'roster_limit', day: 2 }]);
    expect(mockCache.getPlayersByTeam(1)).toHaveLength(90);
  });

  it('multi-win day: cap is re-checked live after each signing; the team never goes over', async () => {
    addTeam(1, { size: 52, room: 30 });
    addTeam(2, { size: 50, room: 80 });
    addFa('a', 'WR', [offer(1, contract(18, 3, 3)), offer(2, contract(11, 3, 3))]);
    addFa('b', 'CB', [offer(1, contract(18, 3, 3)), offer(2, contract(11, 3, 3))]);
    const s = await AiLogic.processFreeAgencyDay(2);
    expect(s.signed).toEqual([{ playerId: 'a', teamId: 1, day: 2 }, { playerId: 'b', teamId: 2, day: 2 }]);
    expect(s.rejected).toEqual([{ playerId: 'b', teamId: 1, reason: 'cap', day: 2 }]);
    expect(mockCache.getTeam(1).capRoom).toBeGreaterThanOrEqual(0);
  });
});

describe('over-cap teams are recorded, never cut', () => {
  it('a team already over the cap is rejected and keeps its roster', async () => {
    addTeam(1, { size: 55, room: -6 });
    const before = mockCache.getPlayersByTeam(1).map((pl) => pl.id);
    expect(mockCache.getTeam(1).capRoom).toBeLessThan(0);
    addFa('a', 'WR', [offer(1, contract(12, 3, 3))]);
    const s = await AiLogic.processFreeAgencyDay(2);
    expect(s.rejected).toEqual([{ playerId: 'a', teamId: 1, reason: 'cap', day: 2 }]);
    expect(mockCache.getPlayersByTeam(1).map((pl) => pl.id)).toEqual(before);
  });
});

describe('evaluateOffers on the shared softened ask', () => {
  it('Day 3: the ask is 0.88 of Day 1 and the weak floor is 0.6216 of its total', () => {
    addTeam(1, { size: 50, room: 60 });
    // Day-3 ask 8.8 × 3 + 2.6 = 29.0 → floor ≈ 18.03.
    const strong = addFa('s', 'WR', [offer(1, contract(6.1, 3, 0))]); // 18.3
    const weak = addFa('w', 'WR', [offer(1, contract(5.9, 3, 0))]);   // 17.7
    expect(AiLogic.evaluateOffers(strong, 3).signed).toBe(true);
    const held = AiLogic.evaluateOffers(weak, 3);
    expect(held.signed).toBe(false);
    expect(held.heldOutWeak).toBe(true);
  });

  it('the user\'s offer at the card ask shown that day is never weak', () => {
    addTeam(1, { size: 50, room: 60 });
    const userOffer = contract(5, 3, 0); // 15 total: below the AI floor on Day 3
    const p = addFa('u', 'WR', [offer(USER, userOffer)]);
    store.meta.pendingOffers = [createPendingOffer({
      playerId: 'u', teamId: USER, contract: userOffer, day: 3,
      demandSnapshot: { baseAnnual: 5, yearsTotal: 3, signingBonus: 1 }, createdAt: 1,
    })];
    const decision = AiLogic.evaluateOffers(p, 3);
    expect(decision.signed).toBe(true);
    expect(decision.offer.teamId).toBe(USER);
  });
});
