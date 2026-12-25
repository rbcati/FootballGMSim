/**
 * PR J2d: an AI depth re-signing at contract expiry (retainAiDepthAtExpiry in
 * the worker) never costs more in Year 1 than the player would ask for on the
 * first day of free agency. Mocked cache; the real market price and the real
 * ask are recorded as the worker reads them, so no price is hardcoded here.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  const state = { store: { meta: {}, teams: new Map(), players: new Map() }, asks: [], markets: new Map() };
  const mockCache = {
    getMeta: () => state.store.meta,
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
vi.mock('../../src/core/freeAgency/faMarketPricing.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, buildFaDecisionAsk: vi.fn(actual.buildFaDecisionAsk) };
});
vi.mock('../../src/core/ai-logic.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, buildMinimumRosterContract: vi.fn(actual.buildMinimumRosterContract) };
});

const pricing = await import('../../src/core/freeAgency/faMarketPricing.js');
const aiLogic = await import('../../src/core/ai-logic.js');
const { buildFaDecisionAsk: realAsk } = await vi.importActual('../../src/core/freeAgency/faMarketPricing.js');
const realMarket = aiLogic.buildMinimumRosterContract.getMockImplementation();
const { planContractExpiry } = await import('../../src/core/contracts/contractExpiry.js');
const { Utils } = await import('../../src/core/utils.js');
const { retainAiDepthAtExpiry } = await import('../../src/worker/worker.js');

const BUF = 0;
const TARGET = 46;
const hit = (deal) => deal.baseAnnual + deal.signingBonus / deal.years;
const tenth = (n) => Math.round(n * 10) / 10;

let seq = 0;
function add(teamId, patch = {}, { years = 1, base = 1 } = {}) {
  seq += 1;
  const p = {
    id: `p${seq}`, name: `P${seq}`, teamId, pos: 'LB', ovr: 65, potential: 65, age: 27, morale: 70,
    status: teamId == null ? 'free_agent' : 'active',
    contract: { baseAnnual: base, signingBonus: 0, years, yearsTotal: Math.max(years, 1), yearsRemaining: years },
    ...patch,
  };
  h.state.store.players.set(p.id, p);
  return p;
}
const addTeam = (id, cap) => h.state.store.teams.set(id, { id, abbr: `T${id}`, capTotal: cap, deadCap: 0 });
/** `count` players under contract through next season, $1M each. */
const signedPlayers = (teamId, count) => { for (let i = 0; i < count; i += 1) add(teamId, {}, { years: 3 }); };

function reset({ userTeamId = 31, cap = 5000 } = {}) {
  seq = 0;
  h.state.store = {
    meta: { userTeamId, year: 2027, phase: 'offseason_resign', economy: { currentSalaryCap: cap } },
    teams: new Map(),
    players: new Map(),
  };
}

/** Run the function; return its deals joined to the ask and market price it read. */
function run() {
  h.state.asks = [];
  h.state.markets = new Map();
  const plan = planContractExpiry(h.mockCache.getAllPlayers());
  const releasesBefore = plan.releases.map((r) => String(r.playerId));
  const deals = retainAiDepthAtExpiry(plan, h.state.store.meta);
  const askOf = new Map(h.state.asks.map((a) => [a.id, a]));
  return {
    plan,
    releasesBefore,
    deals: deals.map((d) => ({
      ...d,
      player: h.state.store.players.get(d.playerId),
      market: h.state.markets.get(d.playerId),
      askHit: hit(askOf.get(d.playerId).ask),
    })),
  };
}

beforeEach(() => {
  reset();
  aiLogic.buildMinimumRosterContract.mockImplementation((player, team, context) => {
    const contract = realMarket(player, team, context);
    h.state.markets.set(player.id, structuredClone(contract));
    return contract;
  });
  pricing.buildFaDecisionAsk.mockImplementation((player, opts) => {
    const result = realAsk(player, opts);
    h.state.asks.push({ id: player.id, salary: player.contract.baseAnnual, pool: opts.pool, day: opts.day, ask: result.ask });
    return result;
  });
});
afterEach(() => { delete globalThis.__FOOTBALL_GM_LITE_BATCH_SIM__; });

/** Every position, rating band and age group, 40 expiring players per AI team. */
function buildGrid() {
  const rows = [];
  for (const pos of ['QB', 'WR', 'RB', 'TE', 'OT', 'OL', 'DL', 'LB', 'CB', 'S', 'K', 'P']) {
    for (const ovr of [58, 63, 67, 71, 74, 77, 79, 82, 86, 90, 93, 97]) {
      for (const age of [23, 27, 31, 34]) rows.push({ pos, ovr, potential: Math.min(99, ovr + (age === 23 ? 4 : 0)), age });
    }
  }
  rows.forEach((row, i) => {
    const teamId = Math.floor(i / 40);
    if (!h.state.store.teams.has(teamId)) addTeam(teamId, 5000);
    add(teamId, row, { base: 0.8 + (i % 5) });
  });
  return rows.length;
}

describe('PR J2d: depth re-signings are capped at the Day-1 ask', () => {
  it('writes the lower of market price and ask for every position, rating and age', () => {
    const total = buildGrid();
    const { deals } = run();
    expect(deals).toHaveLength(total);

    let capped = 0;
    let untouched = 0;
    let untouchedUnder80 = 0;
    let roundedAbove = 0;
    for (const { player, contract, market, askHit } of deals) {
      const label = `${player.pos} ${player.ovr} age ${player.age}`;
      const factor = askHit / hit(market);
      expect(hit(contract), label).toBeLessThanOrEqual(Math.min(hit(market), askHit));
      // Only the two money fields can differ from the market deal.
      expect({ ...contract, baseAnnual: 0, signingBonus: 0 }, label).toEqual({ ...market, baseAnnual: 0, signingBonus: 0 });
      if (hit(market) <= askHit) {
        untouched += 1;
        if (player.ovr < 80) untouchedUnder80 += 1;
        expect(contract, label).toEqual(market);
        continue;
      }
      capped += 1;
      const naive = { ...market, baseAnnual: tenth(market.baseAnnual * factor), signingBonus: tenth(market.signingBonus * factor) };
      if (hit(naive) > askHit) roundedAbove += 1;
      else expect(contract, label).toEqual(naive);
      for (const field of ['baseAnnual', 'signingBonus']) {
        expect(contract[field], label).toBe(tenth(contract[field]));
        expect(contract[field], label).toBeGreaterThanOrEqual(0);
        expect(contract[field], label).toBeLessThanOrEqual(naive[field]);
      }
      // The league minimum survives, and rounding never gives back a real raise.
      expect(contract.baseAnnual, label).toBeGreaterThanOrEqual(0.8);
      expect(askHit - hit(contract), label).toBeLessThan(0.11);
    }
    expect(capped).toBeGreaterThan(50);
    expect(untouched).toBeGreaterThan(50);
    expect(untouchedUnder80).toBeGreaterThan(20);
    expect(roundedAbove).toBeGreaterThan(5);
  });

  it('gives back $0.1M of bonus, then salary, when rounding lands above the ask', () => {
    addTeam(3, 5000);
    const star = add(3, { ovr: 95 });
    const price = (market, ask) => {
      aiLogic.buildMinimumRosterContract.mockReturnValueOnce({ yearsTotal: market.years, guaranteedPct: 0.55, ...market });
      pricing.buildFaDecisionAsk.mockReturnValueOnce({ ask });
      const plan = planContractExpiry([star]);
      return retainAiDepthAtExpiry(plan, h.state.store.meta)[0].contract;
    };
    // 22.5 -> 13.3667 rounds to 11.9 + 5.9/4 = 13.375, just above the ask.
    expect(price({ baseAnnual: 20, signingBonus: 10, years: 4 }, { baseAnnual: 10.1, signingBonus: 9.8, years: 3 }))
      .toEqual({ baseAnnual: 11.9, signingBonus: 5.8, years: 4, yearsTotal: 4, guaranteedPct: 0.55 });
    // No bonus to give back: 5.0 -> 4.36 rounds to 4.4, so the salary steps down.
    expect(price({ baseAnnual: 5, signingBonus: 0, years: 1 }, { baseAnnual: 4.1, signingBonus: 0.52, years: 2 }))
      .toEqual({ baseAnnual: 4.3, signingBonus: 0, years: 1, yearsTotal: 1, guaranteedPct: 0.55 });
    // Nothing to divide by: the deal is left as it was.
    expect(price({ baseAnnual: 20, signingBonus: 0, years: 0 }, { baseAnnual: 5, signingBonus: 0, years: 1 }))
      .toEqual({ baseAnnual: 20, signingBonus: 0, years: 0, yearsTotal: 0, guaranteedPct: 0.55 });
    expect(price({ baseAnnual: 20, signingBonus: 0, years: 1 }, { baseAnnual: 5, signingBonus: 0, years: 0 }))
      .toEqual({ baseAnnual: 20, signingBonus: 0, years: 1, yearsTotal: 1, guaranteedPct: 0.55 });
  });

  it('asks against the expiring salary, not the new deal', () => {
    addTeam(3, 5000);
    const cheap = add(3, { ovr: 95, pos: 'WR' }, { base: 0.8 });
    const paid = add(3, { ovr: 95, pos: 'WR' }, { base: 34 });
    const { deals } = run();
    expect(h.state.asks.map((a) => [a.id, a.salary, a.day])).toEqual([[cheap.id, 0.8, 1], [paid.id, 34, 1]]);
    const deal = (p) => deals.find((d) => d.playerId === p.id);
    // Feeding the market deal back in as his salary would lift the ask past it.
    const inflated = hit(realAsk({ ...cheap, contract: deal(cheap).market }, { pool: h.state.asks[0].pool, day: 1 }).ask);
    expect(inflated).toBeGreaterThan(hit(deal(cheap).market));
    expect(hit(deal(cheap).contract)).toBeLessThanOrEqual(deal(cheap).askHit);
    expect(deal(cheap).askHit).toBeLessThan(inflated);
    // The salary he already earns still holds his ask up.
    expect(deal(paid).askHit).toBeGreaterThan(deal(cheap).askHit);
    // The function returns deals; it does not write them.
    expect(cheap.contract.baseAnnual).toBe(0.8);
  });

  it('compares against one pool: free agents plus the expiring players', () => {
    for (const id of [1, 2, 31]) { addTeam(id, 5000); signedPlayers(id, 30); }
    const expiring = [add(1, { ovr: 88 }), add(1, { ovr: 70 }), add(2, { ovr: 91 }), add(2, { extensionDecision: 'let_walk' }), add(31, { ovr: 80 })];
    const freeAgents = [add(null, { ovr: 77 }), add(null, { ovr: 60 })];
    add(null, { status: 'retired' });
    add(null, { status: 'draft_eligible' });
    const { releasesBefore } = run();
    expect(releasesBefore.sort()).toEqual(expiring.map((p) => p.id).sort());
    expect(h.state.asks.length).toBe(3);
    const pools = new Set(h.state.asks.map((a) => a.pool));
    expect(pools.size).toBe(1);
    expect([...pools][0].map((p) => p.id).sort()).toEqual([...expiring, ...freeAgents].map((p) => p.id).sort());
  });

  it('keeps the league minimum for every open slot up to 53', () => {
    const MIN = 0.8;
    const signWith = (room) => {
      reset({ cap: 40 + room });
      addTeam(3, 40 + room);
      signedPlayers(3, 40);
      const star = add(3, { ovr: 95, pos: 'WR' }, { base: 1 });
      const result = run();
      return { star, ...result };
    };
    const { deals: [rich] } = signWith(500);
    const price = hit(rich.contract);
    expect(price).toBeLessThan(hit(rich.market));
    // 41 on the roster after him: 12 slots still to fill at the minimum.
    const exact = price + 12 * MIN;
    const fits = signWith(exact + 0.05);
    expect(fits.deals).toHaveLength(1);
    expect(fits.plan.releases).toEqual([]);
    const short = signWith(exact - 0.05);
    expect(short.deals).toEqual([]);
    expect(short.plan.releases.map((r) => r.playerId)).toEqual([short.star.id]);
  });

  it('still stops at the 46-player target, best players first', () => {
    addTeam(3, 5000);
    signedPlayers(3, 43);
    const expiring = [72, 94, 66, 88, 79].map((ovr) => add(3, { ovr }));
    const { deals, plan } = run();
    expect(deals.map((d) => d.player.ovr)).toEqual([94, 88, 79]);
    expect(43 + deals.length).toBe(TARGET);
    expect(plan.releases.map((r) => r.playerId).sort()).toEqual([expiring[0].id, expiring[2].id].sort());
  });

  it('treats BUF (teamId 0) like any team: capped as an AI, left alone as the user', () => {
    const buffalo = (userTeamId) => {
      reset({ userTeamId });
      addTeam(BUF, 5000);
      signedPlayers(BUF, 40);
      add(BUF, { ovr: 95, pos: 'WR' });
      return run();
    };
    const ai = buffalo(31).deals;
    expect(ai).toHaveLength(1);
    expect(ai[0].teamId).toBe(BUF);
    expect(hit(ai[0].market)).toBeGreaterThan(ai[0].askHit);
    expect(hit(ai[0].contract)).toBeLessThanOrEqual(ai[0].askHit);
    const user = buffalo(BUF);
    expect(user.deals).toEqual([]);
    expect(user.plan.releases).toHaveLength(1);
    globalThis.__FOOTBALL_GM_LITE_BATCH_SIM__ = true;
    expect(buffalo(BUF).deals.map((d) => d.contract)).toEqual(ai.map((d) => d.contract));
  });

  it('draws no random numbers and repeats exactly', () => {
    buildGrid();
    Utils.setSeed(1684);
    const seedBefore = Utils.getSeed();
    const random = vi.spyOn(Math, 'random');
    const first = run().deals.map((d) => [d.playerId, d.contract]);
    const second = run().deals.map((d) => [d.playerId, d.contract]);
    expect(random).not.toHaveBeenCalled();
    random.mockRestore();
    expect(Utils.getSeed()).toBe(seedBefore);
    expect(second).toEqual(first);
  });
});
