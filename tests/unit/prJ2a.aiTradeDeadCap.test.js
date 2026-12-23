/**
 * PR J2a — the weekly 1-for-1 AI swap (trade-logic executeTrade) books the
 * dead cap PR #1835's guard assumes, and stores both teams' new cap totals.
 *
 * Valuation is stubbed to neutral, as in aiTradeHardCapGuard.test.js, so the
 * swap under test always clears every check except the cap guard.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const store = vi.hoisted(() => ({ meta: null, teams: new Map(), players: new Map(), calls: [] }));

vi.mock('../../src/db/cache.js', () => ({
  cache: {
    getMeta: () => store.meta,
    getAllTeams: () => [...store.teams.values()],
    getTeam: (id) => store.teams.get(Number(id)),
    getPlayersByTeam: (teamId) => [...store.players.values()].filter((p) => Number(p.teamId) === Number(teamId)),
    getAllPlayers: () => [...store.players.values()],
    updatePlayer: (id, patch) => { store.players.set(String(id), { ...store.players.get(String(id)), ...patch }); },
    updateTeam: (id, patch) => { store.teams.set(Number(id), { ...store.teams.get(Number(id)), ...patch }); },
  },
}));
vi.mock('../../src/db/index.js', () => ({ Transactions: { add: vi.fn(async () => {}) } }));
vi.mock('../../src/core/news-engine.js', () => ({ default: { logNews: vi.fn(async () => {}) } }));
vi.mock('../../src/core/contracts/releaseDeadCap.js', async (orig) => {
  const actual = await orig();
  return {
    accrueReleaseDeadCap: (teamId, contract, meta) => {
      const booked = actual.accrueReleaseDeadCap(teamId, contract, meta);
      store.calls.push({ teamId, booked });
      return booked;
    },
  };
});
vi.mock('../../src/core/trades/assetValuation.js', async (orig) => ({ ...(await orig()), getAssetValue: () => 100 }));
vi.mock('../../src/core/marketRealismModel.js', async (orig) => ({
  ...(await orig()),
  adjustTradeValueForMarketRealism: (_p, v) => v,
  evaluateTradeActionRealism: () => ({ shouldAvoid: false, capRisk: 0, flags: [], fitScore: 28 }),
}));
vi.mock('../../src/core/trades/tradeRequestEngine.js', async (orig) => ({ ...(await orig()), computeTradeValueModifier: () => null }));
vi.mock('../../src/core/aiTeamStrategy.js', async (orig) => ({ ...(await orig()), buildAiTeamStrategy: () => ({}) }));
vi.mock('../../src/core/trades/teamStrategicDirection.js', async (orig) => ({
  ...(await orig()), classifyTeamStrategicPosture: () => 'neutral', applyStrategicValuationModifiers: (_a, v) => v,
}));
vi.mock('../../src/core/trades/tradeDeadlinePressure.js', async (orig) => ({
  ...(await orig()), classifyDeadlinePosture: () => 'neutral', getTradeDeadlinePressure: () => ({ active: false }),
}));
vi.mock('../../src/core/trades/tradePositionalNeeds.js', async (orig) => ({
  ...(await orig()), calculateTeamDepthDeficiencies: () => ({}), applyPositionalNeedModifiers: (_a, v) => v,
}));
vi.mock('../../src/core/trades/tradeFinancialModifiers.js', async (orig) => ({
  ...(await orig()), applyContractCapBurdenModifiers: (_a, v) => v,
}));
vi.mock('../../src/core/tradeWindow.js', async (orig) => ({
  ...(await orig()), getTradeWindowSnapshot: () => ({ currentWeek: 5, deadlineWeek: 9 }),
}));

const { runAIToAITrades, evaluateAiTradeCapLegality, computeLegalityCapUsed } = await import('../../src/core/trade-logic.js');

const HARD_CAP = 311.74;
const STARTERS = { QB: 1, RB: 2, WR: 3, TE: 1, OL: 5, DL: 4, LB: 3, CB: 2, S: 2 };
const flat = (baseAnnual, years = 2) => ({ baseAnnual, signingBonus: 0, years, yearsTotal: years });

/** A full lineup short one position, plus one spare player, with `room` left under the cap. */
function buildTeam({ id, abbr, missingPos, sparePos, spareContract, room, team = {} }) {
  let n = id * 100;
  const add = (pos, ovr, contract) => ({ id: n++, teamId: id, pos, ovr, pot: ovr, age: 26, name: `${pos}${n}`, status: 'active', contract });
  const roster = Object.entries(STARTERS).filter(([pos]) => pos !== missingPos)
    .flatMap(([pos, count]) => Array.from({ length: count }, () => add(pos, 80, flat(10))));
  const spare = add(sparePos, 75, spareContract);
  roster.push(spare);
  const built = { id, abbr, name: abbr, wins: 3, losses: 2, deadCap: 0, ...team };
  const qb = roster.find((p) => p.pos === 'QB');
  qb.contract = flat(HARD_CAP - room - computeLegalityCapUsed(built, roster.filter((p) => p !== qb)));
  return { team: built, roster, spare };
}

function load({ phase = 'regular', nyjRoom = 20, nyj = {}, mia = {}, rbContract, teContract }) {
  const a = buildTeam({ id: 1, abbr: 'NYJ', missingPos: 'TE', sparePos: 'RB', spareContract: rbContract, room: nyjRoom, team: nyj });
  const b = buildTeam({ id: 2, abbr: 'MIA', missingPos: 'RB', sparePos: 'TE', spareContract: teContract, room: 20, team: mia });
  store.meta = {
    phase, year: 2026, currentWeek: 5, currentSeasonId: 's2026', userTeamId: 99,
    settings: { salaryCap: 301.2 }, economy: { baseSalaryCap: 301.2, currentSalaryCap: HARD_CAP },
  };
  store.teams = new Map([a, b].map((t) => [t.team.id, { ...t.team }]));
  store.players = new Map([a, b].flatMap((t) => t.roster).map((p) => [String(p.id), structuredClone(p)]));
  return { a, b };
}
const teamOf = (built) => store.players.get(String(built.spare.id)).teamId;
const usedBy = (id) => computeLegalityCapUsed(store.teams.get(id), [...store.players.values()].filter((p) => p.teamId === id));

beforeEach(() => { store.calls = []; });

describe('executeTrade dead cap', () => {
  const rbContract = { baseAnnual: 2, signingBonus: 9, years: 3, yearsTotal: 3 }; // $3M a year
  const teContract = { baseAnnual: 4, signingBonus: 4, years: 1, yearsTotal: 2 }; // $2M, last year

  it('charges each team for the player it sends and stores both new cap totals', async () => {
    const { a, b } = load({ rbContract, teContract, mia: { deadCap: 1.5, deadMoneyNextYear: 0.5 } });
    const guard = evaluateAiTradeCapLegality({
      teamA: a.team, rosterA: a.roster, playerFromA: a.spare,
      teamB: b.team, rosterB: b.roster, playerFromB: b.spare,
      hardCap: HARD_CAP, phase: 'regular',
    });

    await runAIToAITrades();

    expect([teamOf(a), teamOf(b)]).toEqual([2, 1]);
    // The weekly pass shuffles the teams, so either side can be booked first.
    expect(store.calls.toSorted((x, y) => x.teamId - y.teamId)).toEqual([{ teamId: 1, booked: 9 }, { teamId: 2, booked: 2 }]);
    expect(store.teams.get(1)).toMatchObject({ deadCap: 3, deadMoneyNextYear: 6 });
    expect(store.teams.get(2)).toMatchObject({ deadCap: 3.5, deadMoneyNextYear: 0.5 });
    // Exactly what the guard predicted, in the cap totals and in the stored fields.
    for (const [id, side] of [[1, guard.teamA], [2, guard.teamB]]) {
      expect(usedBy(id)).toBeCloseTo(side.capAfter, 6);
      expect(store.teams.get(id).capUsed).toBeCloseTo(side.capAfter, 1);
      expect(store.teams.get(id).capRoom).toBeCloseTo(HARD_CAP - side.capAfter, 1);
    }
  });

  it('books nothing when the PR #1835 guard refuses the swap', async () => {
    const { a, b } = load({ rbContract, teContract, nyjRoom: 1 }); // $5M out, $6M in, $3M dead
    await runAIToAITrades();
    expect([teamOf(a), teamOf(b)]).toEqual([1, 2]);
    expect(store.calls).toEqual([]);
  });

  it('works on minimal teams without stored cap or dead-money fields', async () => {
    const { a, b } = load({ rbContract, teContract: flat(5), nyj: { deadCap: undefined }, mia: { deadCap: undefined } });
    await runAIToAITrades();
    expect([teamOf(a), teamOf(b)]).toEqual([2, 1]);
    expect(store.teams.get(1)).toMatchObject({ deadCap: 3, deadMoneyNextYear: 6 });
    expect(store.teams.get(2).deadCap ?? 0).toBe(0);
    for (const id of [1, 2]) expect(Number.isFinite(store.teams.get(id).capRoom)).toBe(true);
  });
});
