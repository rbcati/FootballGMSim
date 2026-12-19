/**
 * AI-to-AI trade hard-cap guard (P0 save deadlock).
 *
 * runAIToAITrades previously used cap room only to scale valuation, so a swap
 * could push a team past the hard cap (e.g. NYJ: $1.86M room, $2.2M RB out,
 * $5.0M TE in → $312.68M / $311.74M) and the pre-advance legality gate then
 * blocked every advance. These tests pin the exact post-trade check, for both
 * teams, including outgoing signing-bonus dead-cap acceleration.
 *
 * Valuation layers are stubbed to neutral pass-throughs so the only thing
 * deciding a candidate in the runAIToAITrades cases is the cap guard; each
 * rejection case has a matching control that executes with more room.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

// ── In-memory cache / persistence stubs ───────────────────────────────────────
const store = vi.hoisted(() => ({ meta: null, teams: new Map(), players: new Map() }));

vi.mock('../../src/db/cache.js', () => ({
  cache: {
    getMeta: () => store.meta,
    getAllTeams: () => [...store.teams.values()],
    getTeam: (id) => store.teams.get(Number(id)),
    getPlayersByTeam: (teamId) => [...store.players.values()].filter((p) => Number(p.teamId) === Number(teamId)),
    getAllPlayers: () => [...store.players.values()],
    updatePlayer: vi.fn((id, patch) => {
      const p = store.players.get(String(id));
      if (p) store.players.set(String(id), { ...p, ...patch });
    }),
    updateTeam: vi.fn((id, patch) => {
      const t = store.teams.get(Number(id));
      if (t) store.teams.set(Number(id), { ...t, ...patch });
    }),
  },
}));
vi.mock('../../src/db/index.js', () => ({ Transactions: { add: vi.fn(async () => {}) } }));
vi.mock('../../src/core/news-engine.js', () => ({ default: { logNews: vi.fn(async () => {}) } }));

// ── Neutral valuation stubs (isolate the cap guard) ───────────────────────────
vi.mock('../../src/core/trades/assetValuation.js', async (orig) => ({ ...(await orig()), getAssetValue: () => 100 }));
vi.mock('../../src/core/marketRealismModel.js', async (orig) => ({
  ...(await orig()),
  adjustTradeValueForMarketRealism: (_p, v) => v,
  evaluateTradeActionRealism: () => ({ shouldAvoid: false, capRisk: 0, flags: [], fitScore: 28 }),
}));
vi.mock('../../src/core/trades/tradeRequestEngine.js', async (orig) => ({ ...(await orig()), computeTradeValueModifier: () => null }));
vi.mock('../../src/core/aiTeamStrategy.js', async (orig) => ({ ...(await orig()), buildAiTeamStrategy: () => ({}) }));
vi.mock('../../src/core/trades/teamStrategicDirection.js', async (orig) => ({
  ...(await orig()),
  classifyTeamStrategicPosture: () => 'neutral',
  applyStrategicValuationModifiers: (_a, v) => v,
}));
vi.mock('../../src/core/trades/tradeDeadlinePressure.js', async (orig) => ({
  ...(await orig()),
  classifyDeadlinePosture: () => 'neutral',
  getTradeDeadlinePressure: () => ({ active: false }),
  applyDeadlinePressureModifiers: (_a, v) => v,
}));
vi.mock('../../src/core/trades/tradePositionalNeeds.js', async (orig) => ({
  ...(await orig()),
  calculateTeamDepthDeficiencies: () => ({}),
  applyPositionalNeedModifiers: (_a, v) => v,
}));
vi.mock('../../src/core/trades/tradeFinancialModifiers.js', async (orig) => ({
  ...(await orig()),
  applyContractCapBurdenModifiers: (_a, v) => v,
}));
vi.mock('../../src/core/tradeWindow.js', async (orig) => ({
  ...(await orig()),
  getTradeWindowSnapshot: () => ({ currentWeek: 5, deadlineWeek: 9 }),
}));

const { cache } = await import('../../src/db/cache.js');
const { validateLeagueTeamLegality } = await import('../../src/core/teamValidation.js');
const {
  runAIToAITrades,
  evaluateAiTradeCapLegality,
  computeLegalityCapUsed,
  getTradeDeadCapThisYear,
  resolveAiTradeHardCap,
} = await import('../../src/core/trade-logic.js');

// ── Fixtures ──────────────────────────────────────────────────────────────────
const HARD_CAP = 311.74;
const STARTERS = { QB: 1, RB: 2, WR: 3, TE: 1, OL: 5, DL: 4, LB: 3, CB: 2, S: 2 };

let nextId = 1;
function player(teamId, pos, ovr, contract) {
  const id = nextId++;
  return { id, teamId, pos, ovr, pot: ovr, age: 26, name: `${pos}${id}`, status: 'active', contract };
}
const flat = (baseAnnual, years = 2) => ({ baseAnnual, signingBonus: 0, years, yearsTotal: years });

/**
 * Full starting lineup at OVR 80 except `missingPos`, plus one tradeable depth
 * player at `surplusPos`. Filler salaries are tuned so the team's cap room
 * under HARD_CAP equals `room` exactly as the legality gate sees it.
 */
function buildTeam({ id, abbr, missingPos, surplusPos, surplusContract, room, deadCap = 0 }) {
  const roster = [];
  for (const [pos, count] of Object.entries(STARTERS)) {
    if (pos === missingPos) continue;
    for (let i = 0; i < count; i += 1) roster.push(player(id, pos, 80, flat(10)));
  }
  const surplus = player(id, surplusPos, 75, surplusContract);
  roster.push(surplus);
  const team = { id, abbr, name: abbr, deadCap, wins: 3, losses: 2 };
  // Absorb the remainder in the QB's base so used = HARD_CAP − room.
  const qb = roster.find((p) => p.pos === 'QB');
  const usedWithoutQb = computeLegalityCapUsed(team, roster.filter((p) => p !== qb));
  qb.contract = flat(Math.round((HARD_CAP - room - usedWithoutQb) * 100) / 100);
  return { team, roster, surplus };
}

function loadLeague(...built) {
  store.meta = {
    phase: 'regular', year: 2026, currentWeek: 5, currentSeasonId: 's2026', userTeamId: 99,
    settings: { salaryCap: 301.2 },
    economy: { baseSalaryCap: 301.2, currentSalaryCap: HARD_CAP },
  };
  store.teams = new Map(built.map((b) => [b.team.id, { ...b.team }]));
  store.players = new Map(built.flatMap((b) => b.roster).map((p) => [String(p.id), structuredClone(p)]));
}

function snapshot() {
  return { teams: structuredClone([...store.teams.entries()]), players: structuredClone([...store.players.entries()]) };
}

function gateCapIssues() {
  return validateLeagueTeamLegality({
    teams: [...store.teams.values()],
    players: [...store.players.values()],
    phase: 'regular',
    hardCap: HARD_CAP,
  }).issues.filter((i) => i.code === 'cap_limit');
}

/** NYJ needs a TE and has a surplus RB; MIA needs an RB and has a surplus TE. */
function nyjMiaLeague({ nyjRoom, nyjOutgoing, miaRoom = 40, miaOutgoing = flat(5.0) }) {
  nextId = 1;
  const nyj = buildTeam({ id: 1, abbr: 'NYJ', missingPos: 'TE', surplusPos: 'RB', surplusContract: nyjOutgoing, room: nyjRoom });
  const mia = buildTeam({ id: 2, abbr: 'MIA', missingPos: 'RB', surplusPos: 'TE', surplusContract: miaOutgoing, room: miaRoom });
  return { nyj, mia };
}

beforeEach(() => {
  vi.clearAllMocks();
});

// ── Pure guard ────────────────────────────────────────────────────────────────
describe('evaluateAiTradeCapLegality (pure)', () => {
  it('reads the hard cap the legality gate uses (economy currentSalaryCap)', () => {
    expect(resolveAiTradeHardCap({ settings: { salaryCap: 301.2 }, economy: { currentSalaryCap: HARD_CAP } })).toBe(HARD_CAP);
    expect(resolveAiTradeHardCap({})).toBe(301.2);
  });

  it('rejects the exact NYJ swap: $1.86M room, $2.2M RB out, $5.0M TE in → $312.68M / $311.74M', () => {
    const { nyj, mia } = nyjMiaLeague({ nyjRoom: 1.86, nyjOutgoing: flat(2.2) });
    expect(HARD_CAP - computeLegalityCapUsed(nyj.team, nyj.roster)).toBeCloseTo(1.86, 6);

    const res = evaluateAiTradeCapLegality({
      teamA: nyj.team, rosterA: nyj.roster, playerFromA: nyj.surplus,
      teamB: mia.team, rosterB: mia.roster, playerFromB: mia.surplus,
      hardCap: HARD_CAP, phase: 'regular',
    });
    expect(res.ok).toBe(false);
    expect(res.teamA.ok).toBe(false);
    expect(res.teamA.capAfter).toBeCloseTo(312.68, 6);
    expect(res.teamA.deadCapAcceleration).toBe(0);
    expect(res.teamB.ok).toBe(true);
  });

  it('rejects a swap that is cap-hit neutral until outgoing signing-bonus dead cap is accelerated', () => {
    // NYJ's RB: $2.0M base + $9.0M bonus over 3 years ($3.0M/yr proration) = $5.0M cap hit,
    // swapped for MIA's $5.0M TE. Salary-for-salary it is neutral (the old
    // "capRoom + outgoing cap hit" math sees $1.86M + $5.0M ≥ $5.0M), but trading
    // the RB accelerates $3.0M of unamortized bonus onto NYJ this season.
    const bonusRb = { baseAnnual: 2.0, signingBonus: 9.0, years: 3, yearsTotal: 3 };
    const { nyj, mia } = nyjMiaLeague({ nyjRoom: 1.86, nyjOutgoing: bonusRb });

    expect(getTradeDeadCapThisYear(nyj.surplus, 'regular')).toBeCloseTo(3.0, 9);
    const res = evaluateAiTradeCapLegality({
      teamA: nyj.team, rosterA: nyj.roster, playerFromA: nyj.surplus,
      teamB: mia.team, rosterB: mia.roster, playerFromB: mia.surplus,
      hardCap: HARD_CAP, phase: 'regular',
    });
    expect(res.teamA.outgoingCapHit).toBeCloseTo(res.teamA.incomingCapHit, 9);
    expect(res.teamA.capBefore + res.teamA.incomingCapHit - res.teamA.outgoingCapHit).toBeLessThanOrEqual(HARD_CAP);
    expect(res.teamA.capAfter).toBeCloseTo(HARD_CAP - 1.86 + 3.0, 6);
    expect(res.teamA.ok).toBe(false);
    expect(res.ok).toBe(false);
  });

  it('allows a legal swap where both teams stay under the cap after dead cap + incoming hit', () => {
    const bonusRb = { baseAnnual: 2.0, signingBonus: 9.0, years: 3, yearsTotal: 3 };
    const { nyj, mia } = nyjMiaLeague({ nyjRoom: 3.5, nyjOutgoing: bonusRb, miaRoom: 0.5 });
    const res = evaluateAiTradeCapLegality({
      teamA: nyj.team, rosterA: nyj.roster, playerFromA: nyj.surplus,
      teamB: mia.team, rosterB: mia.roster, playerFromB: mia.surplus,
      hardCap: HARD_CAP, phase: 'regular',
    });
    expect(res.teamA.deadCapAcceleration).toBeCloseTo(3.0, 9);
    expect(res.teamA.capAfter).toBeCloseTo(HARD_CAP - 0.5, 6);
    expect(res.teamB.capAfter).toBeCloseTo(res.teamB.capBefore, 6);
    expect(res.teamB.capAfter).toBeLessThanOrEqual(HARD_CAP);
    expect(res.ok).toBe(true);
  });

  it('lets an already-over team shed cap but never deepen its overage', () => {
    const { nyj, mia } = nyjMiaLeague({ nyjRoom: -1.0, nyjOutgoing: flat(6.0) });
    const shed = evaluateAiTradeCapLegality({
      teamA: nyj.team, rosterA: nyj.roster, playerFromA: nyj.surplus,
      teamB: mia.team, rosterB: mia.roster, playerFromB: mia.surplus,
      hardCap: HARD_CAP, phase: 'regular',
    });
    expect(shed.teamA.overBefore).toBe(true);
    expect(shed.teamA.ok).toBe(true);

    const { nyj: nyj2, mia: mia2 } = nyjMiaLeague({ nyjRoom: -1.0, nyjOutgoing: flat(4.0) });
    const deepen = evaluateAiTradeCapLegality({
      teamA: nyj2.team, rosterA: nyj2.roster, playerFromA: nyj2.surplus,
      teamB: mia2.team, rosterB: mia2.roster, playerFromB: mia2.surplus,
      hardCap: HARD_CAP, phase: 'regular',
    });
    expect(deepen.teamA.ok).toBe(false);
  });
});

// ── runAIToAITrades integration ───────────────────────────────────────────────
describe('runAIToAITrades hard-cap guard', () => {
  it('control: the NYJ/MIA candidate executes when NYJ has room for it', async () => {
    const { nyj, mia } = nyjMiaLeague({ nyjRoom: 5.0, nyjOutgoing: flat(2.2) });
    loadLeague(nyj, mia);
    await runAIToAITrades();
    expect(store.players.get(String(nyj.surplus.id)).teamId).toBe(2);
    expect(store.players.get(String(mia.surplus.id)).teamId).toBe(1);
    expect(gateCapIssues()).toEqual([]);
  });

  it('skips the exact over-cap NYJ swap and leaves both rosters and caps untouched', async () => {
    const { nyj, mia } = nyjMiaLeague({ nyjRoom: 1.86, nyjOutgoing: flat(2.2) });
    loadLeague(nyj, mia);
    const before = snapshot();

    await runAIToAITrades();

    expect(cache.updatePlayer).not.toHaveBeenCalled();
    expect(cache.updateTeam).not.toHaveBeenCalled();
    expect(snapshot()).toEqual(before);
    expect(gateCapIssues()).toEqual([]);
  });

  it('skips a dead-cap-driven over-cap swap without mutating either team', async () => {
    const bonusRb = { baseAnnual: 2.0, signingBonus: 9.0, years: 3, yearsTotal: 3 };
    const { nyj, mia } = nyjMiaLeague({ nyjRoom: 1.86, nyjOutgoing: bonusRb });
    loadLeague(nyj, mia);
    const before = snapshot();

    await runAIToAITrades();

    expect(cache.updatePlayer).not.toHaveBeenCalled();
    expect(cache.updateTeam).not.toHaveBeenCalled();
    expect(snapshot()).toEqual(before);
  });

  it('skips when the partner team (not the initiator) would go over', async () => {
    const { nyj, mia } = nyjMiaLeague({ nyjRoom: 40, nyjOutgoing: flat(6.0), miaRoom: 0.5, miaOutgoing: flat(5.0) });
    loadLeague(nyj, mia);
    const before = snapshot();
    await runAIToAITrades();
    expect(cache.updatePlayer).not.toHaveBeenCalled();
    expect(snapshot()).toEqual(before);
  });
});
