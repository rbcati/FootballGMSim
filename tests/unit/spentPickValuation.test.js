/**
 * PR B — untradable picks carry exactly zero AI value and never reach an AI
 * offer package (either side), on every AI path.
 */
import { describe, expect, it } from 'vitest';
import { getAssetValue, getPickAssetValue } from '../../src/core/trades/assetValuation.js';
import { getPickBaseValueFromMatrix, calculateFuturePickDecay } from '../../src/core/trades/tradeValuationModifiers.js';
import { calculatePackageAdjustedValue } from '../../src/core/trades/packageValuation.js';
import { buildPickTradabilityContext, selectTradeUpFuturePicks } from '../../src/core/draft/pickTradability.js';
import {
  generateAITradeBlock,
  generateInboundOffersToUser,
  pruneStaleInboundOffers,
} from '../../src/core/trades/tradeBlockGenerator.js';
import { buildAITradeOffer, improveAIOffer } from '../../src/core/trades/aiTradeEngine.js';
import { findTradableAsset } from '../../src/core/trades/aiToAiTradeEngine.js';
import { buildTradeUpPackage } from '../../src/core/draft/draftTradeEngine.js';

const YEAR = 2026;
const R1 = getPickBaseValueFromMatrix(1);
const pk = (over = {}) => ({ id: 'p', round: 1, season: YEAR, originalOwner: 1, currentOwner: 1, ...over });
const draftCtx = (slots) => buildPickTradabilityContext({ year: YEAR, draftState: { picks: slots, currentPickIndex: 0 } });

describe('getPickAssetValue truth table', () => {
  it('row 1 — currentSeason null, no context: today\'s value (null means unknown, not unused)', () => {
    expect(getPickAssetValue(pk({ season: 2020 }), null)).toBe(R1);
    expect(getPickAssetValue(pk({ season: 2030 }), null)).toBe(R1);
  });

  it('row 2 — currentSeason set, yearsOut < 0: 0 with or without a context', () => {
    expect(getPickAssetValue(pk({ season: 2025 }), YEAR)).toBe(0);
    expect(getPickAssetValue(pk({ season: 2025 }), YEAR, buildPickTradabilityContext({ year: YEAR }))).toBe(0);
    expect(getPickAssetValue({ id: 'legacy', round: 1, year: 2024 }, YEAR)).toBe(0);
  });

  it('row 3 — currentSeason set, yearsOut 0, no context: normal current-pick value', () => {
    expect(getPickAssetValue(pk(), YEAR)).toBe(R1);
  });

  it('row 4 — yearsOut 0, context present and pick tradable: normal current-pick value', () => {
    expect(getPickAssetValue(pk(), YEAR, buildPickTradabilityContext({ year: YEAR, draftState: null }))).toBe(R1);
    expect(getPickAssetValue(pk({ id: 'open' }), YEAR, draftCtx([{ inventoryPickId: 'open', season: YEAR, round: 1, playerId: null }]))).toBe(R1);
  });

  it('row 5 — yearsOut 0, context present and pick NOT tradable (used_in_draft, off-board): 0', () => {
    expect(getPickAssetValue(pk({ id: 'used' }), YEAR, draftCtx([{ inventoryPickId: 'used', season: YEAR, round: 1, playerId: 'x' }]))).toBe(0);
    expect(getPickAssetValue(pk({ id: 'nowhere' }), YEAR, draftCtx([{ inventoryPickId: 'other', season: YEAR, round: 1 }]))).toBe(0);
  });

  it('future picks keep their decayed value; getAssetValue passes the context through', () => {
    const future = pk({ season: 2028 });
    expect(getPickAssetValue(future, YEAR, buildPickTradabilityContext({ year: YEAR }))).toBe(calculateFuturePickDecay(R1, 2028, YEAR));
    expect(getAssetValue(pk({ id: 'used' }), null, { currentSeason: YEAR, pickTradability: draftCtx([{ inventoryPickId: 'used', season: YEAR, round: 1, playerId: 1 }]) })).toBe(0);
    expect(getAssetValue(pk({ season: 2025 }), null, { currentSeason: YEAR })).toBe(0);
  });

  it('calculateFuturePickDecay itself is unchanged (past seasons still return base there)', () => {
    expect(calculateFuturePickDecay(200, 2025, 2026)).toBe(200);
  });
});

describe('calculatePackageAdjustedValue', () => {
  const context = { week: 3, teamDirection: 'balanced', currentSeason: YEAR };
  it('a past-season pick adds nothing; a current/future pick still counts', () => {
    expect(calculatePackageAdjustedValue({ picks: [pk({ season: 2025 })] }, context)).toBe(0);
    expect(calculatePackageAdjustedValue({ picks: [pk()] }, context)).toBeGreaterThan(0);
    const both = calculatePackageAdjustedValue({ picks: [pk(), pk({ id: 'old', season: 2025 })] }, context);
    expect(both).toBe(calculatePackageAdjustedValue({ picks: [pk()] }, context));
  });

  it('a pick the tradability context rejects (used in the active draft) adds nothing', () => {
    const ctx = draftCtx([{ inventoryPickId: 'used', season: YEAR, round: 1, playerId: 9 }]);
    expect(calculatePackageAdjustedValue({ picks: [pk({ id: 'used' })] }, { ...context, pickTradability: ctx })).toBe(0);
  });
});

// ── AI offer generation (live: inbound offers to the user) ───────────────────

function roster(teamId, count = 40) {
  const positions = ['QB', 'RB', 'WR', 'WR', 'TE', 'OL', 'OL', 'DL', 'DL', 'LB', 'CB', 'S'];
  return Array.from({ length: count }, (_, i) => ({
    id: teamId * 1000 + i,
    teamId,
    pos: positions[i % positions.length],
    ovr: 60 + (i % 25),
    potential: 70,
    age: 24 + (i % 10),
    contract: { baseAnnual: 1 + (i % 6), years: 2, yearsTotal: 3 },
  }));
}

describe('AI trade block and inbound offers never use spent picks', () => {
  // A contender AI team (high win pct) puts round ≥4 picks on its block.
  const aiTeam = (id, picks) => ({ id, abbr: `T${id}`, wins: 9, losses: 1, capRoom: 40, picks });
  const spent = [pk({ id: 'old-r4', round: 4, season: 2025, originalOwner: 5, currentOwner: 5 }), pk({ id: 'old-r5', round: 5, season: 2024, originalOwner: 5, currentOwner: 5 })];
  const live = [pk({ id: 'fut-r4', round: 4, season: 2027, originalOwner: 5, currentOwner: 5 })];

  it('generateAITradeBlock lists no past-season or used pick', () => {
    const team = aiTeam(5, [...spent, ...live]);
    const block = generateAITradeBlock(team, roster(5), { currentSeason: YEAR, teamPosture: 'CONTENDER' });
    const pickIds = block.filter((a) => a.assetType === 'pick').map((a) => a.pickId);
    expect(pickIds).not.toContain('old-r4');
    expect(pickIds).not.toContain('old-r5');
    const usedCtx = draftCtx([{ inventoryPickId: 'cur-r4', season: YEAR, round: 4, playerId: 1 }]);
    const block2 = generateAITradeBlock(aiTeam(5, [pk({ id: 'cur-r4', round: 4, originalOwner: 5, currentOwner: 5 })]), roster(5), { currentSeason: YEAR, teamPosture: 'CONTENDER', pickTradability: usedCtx });
    expect(block2.filter((a) => a.assetType === 'pick')).toEqual([]);
  });

  it('generateInboundOffersToUser never offers a spent pick (as block asset or sweetener)', () => {
    const teams = [{ id: 0, abbr: 'USR', wins: 2, losses: 8, capRoom: 30, picks: [] }];
    for (let id = 1; id <= 12; id += 1) teams.push(aiTeam(id, [...spent.map((p) => ({ ...p, id: `${p.id}-${id}`, originalOwner: id, currentOwner: id }))]));
    const players = teams.flatMap((t) => roster(t.id));
    const meta = { year: YEAR, season: 1, phase: 'regular', currentWeek: 4, userTeamId: 0 };
    const offers = generateInboundOffersToUser({ meta, teams, players }, 0, { rngGateChance: 1, maxGeneratedOffersPerWeek: 10, maxActiveOffers: 10 });
    for (const offer of offers) expect(offer.offering.pickIds.filter((id) => String(id).startsWith('old-'))).toEqual([]);
  });

  it('pruneStaleInboundOffers drops offers naming a spent, missing or non-held pick (no ?? fallback)', () => {
    const teams = [
      { id: 0, picks: [pk({ id: 'u-fut', season: 2027, originalOwner: 0, currentOwner: 0 })] },
      { id: 1, picks: [pk({ id: 'a-old', season: 2025 }), pk({ id: 'a-fut', season: 2027 })] },
    ];
    const players = [{ id: 10, teamId: 1 }, { id: 20, teamId: 0 }];
    const meta = { year: YEAR, season: 1, phase: 'regular', currentWeek: 3 };
    const offer = (aiPicks, userPicks = []) => ({ id: `o-${aiPicks.join('-')}-${userPicks.join('-')}`, offeringTeamId: 1, receivingTeamId: 0, week: 3, offering: { playerIds: [10], pickIds: aiPicks }, receiving: { playerIds: [20], pickIds: userPicks } });
    const kept = pruneStaleInboundOffers([
      offer(['a-fut']), offer(['a-old']), offer(['ghost']), offer(['u-fut']), offer([], ['u-fut']), offer([], ['a-fut']),
    ], { meta, teams, players }, 0, { maxActiveOffers: 10 });
    expect(kept.map((o) => o.id).sort()).toEqual(['o--u-fut', 'o-a-fut-'].sort());
  });
});

describe('aiTradeEngine (trade-block marketplace) and AI-to-AI engine', () => {
  const target = { id: 99, teamId: 0, pos: 'WR', ovr: 80, age: 26, contract: { baseAnnual: 5, years: 3 } };
  const aiTeam = { id: 4, abbr: 'AI', wins: 5, losses: 5 };
  const aiPlayers = [target, ...roster(4)];
  const aiPicks = [
    { ...pk({ id: 'old-r1', season: 2025, originalOwner: 4 }), teamId: 4 },
    { ...pk({ id: 'used-r1', season: YEAR, originalOwner: 4 }), teamId: 4 },
    { ...pk({ id: 'fut-r2', season: 2027, round: 2, originalOwner: 4 }), teamId: 4 },
  ];
  const ctx = draftCtx([{ inventoryPickId: 'used-r1', season: YEAR, round: 1, playerId: 5 }]);

  it('buildAITradeOffer / improveAIOffer never package an untradable pick', () => {
    const offer = buildAITradeOffer(target, aiTeam, aiPlayers, aiPicks, YEAR, 3, 7, { pickTradability: ctx });
    const ids = (offer?.offerPicks ?? []).map((p) => p.id);
    expect(ids).not.toContain('old-r1');
    expect(ids).not.toContain('used-r1');
    // Without a context, past-season picks are still worth 0 and never offered.
    const noCtx = buildAITradeOffer(target, aiTeam, aiPlayers, aiPicks, YEAR, 3, 7);
    expect((noCtx?.offerPicks ?? []).map((p) => p.id)).not.toContain('old-r1');
    if (offer) {
      const improved = improveAIOffer({ ...offer, status: 'pending' }, target, aiTeam, aiPlayers, aiPicks, YEAR, 4, 11, { pickTradability: ctx });
      for (const id of (improved?.offerPicks ?? []).map((p) => p.id)) expect(['old-r1', 'used-r1']).not.toContain(id);
    }
  });

  it('findTradableAsset (AI-to-AI contender) never selects an untradable pick, even the most "valuable"', () => {
    const team = { id: 4 };
    const withCtx = findTradableAsset(team, [], aiPicks, 'WR', 'contender', 1, { pickTradability: ctx });
    expect(withCtx?.pick?.id).toBe('fut-r2');
    const onlySpent = findTradableAsset(team, [], aiPicks.slice(0, 2), 'WR', 'contender', 1, { pickTradability: ctx });
    expect(onlySpent).toBeNull();
  });
});

describe('buildTradeUpPackage with inventory-sourced future picks', () => {
  const teams = [
    { id: 8, picks: [
      pk({ id: 'buyer-cur-r2', season: YEAR, round: 2, originalOwner: 8, currentOwner: 8 }),
      pk({ id: 'buyer-past-r2', season: 2025, round: 2, originalOwner: 8, currentOwner: 8 }),
      pk({ id: 'buyer-fut-r3', season: 2027, round: 3, originalOwner: 8, currentOwner: 8 }),
    ] },
  ];
  const meta = { year: YEAR, draftState: { picks: [{ inventoryPickId: 'buyer-cur-r2', season: YEAR, round: 2, playerId: null }], currentPickIndex: 0 } };
  const futurePicks = selectTradeUpFuturePicks(teams, meta);
  const buyerBoardPick = { overall: 40, round: 2, teamId: 8, inventoryPickId: 'buyer-cur-r2' };

  it('round-1 move: the sweetener is a tradable LATER-draft round 2–3 pick, never a past or current-draft one', () => {
    const pkg = buildTradeUpPackage({ id: 8 }, { round: 1 }, buyerBoardPick, futurePicks);
    expect(pkg.futurePick.id).toBe('buyer-fut-r3');
    expect(pkg.currentPickPackage).toBe(buyerBoardPick);
  });

  it('round-1 move without a qualifying future pick is not possible', () => {
    const onlySpent = selectTradeUpFuturePicks([{ id: 8, picks: teams[0].picks.slice(0, 2) }], meta);
    expect(onlySpent).toEqual([]);
    expect(buildTradeUpPackage({ id: 8 }, { round: 1 }, buyerBoardPick, onlySpent)).toBeNull();
  });

  it('round 2 and round 3 moves still use the current-draft board pick (no season filter applied to it)', () => {
    for (const round of [2, 3]) {
      const pkg = buildTradeUpPackage({ id: 8 }, { round }, buyerBoardPick, []);
      expect(pkg).toEqual({ currentPickPackage: buyerBoardPick, futurePick: null });
    }
  });
});

describe('UI-facing derivations', () => {
  it('buildTradeFinderAnalysis never makes a chip from a spent or past-season pick', async () => {
    const { buildTradeFinderAnalysis } = await import('../../src/core/trades/tradeFinderAnalysis.js');
    const userTeam = { id: 0, abbr: 'USR', picks: [
      { id: 'fut', season: 2027, round: 1, originalOwner: 0, currentOwner: 0, tradable: true },
      { id: 'flagged', season: 2026, round: 1, originalOwner: 0, currentOwner: 0, tradable: false, untradableReason: 'used_in_draft' },
      { id: 'old', season: 2025, round: 1, originalOwner: 0, currentOwner: 0 },
    ] };
    const out = buildTradeFinderAnalysis({ userTeam, league: { year: YEAR }, teams: [userTeam], userRoster: [], leaguePlayers: [] });
    expect(out.userPickChips.map((c) => c.pickId)).toEqual(['fut']);
  });

  it('a tradability-only change to a team\'s picks is sent in the next view-state delta', async () => {
    const { serializeLeagueDelta } = await import('../../src/worker/serialization.js');
    const picks = [{ id: 'a', round: 1, season: YEAR, currentOwner: 0, originalOwner: 0, isCompensatory: false, tradable: true, untradableReason: null }];
    const prev = { teams: [{ id: 0, picks }] };
    const next = { teams: [{ id: 0, picks: [{ ...picks[0], tradable: false, untradableReason: 'used_in_draft' }] }] };
    expect(serializeLeagueDelta(next, prev).delta.teams).toBe(next.teams);
    const same = { teams: [{ id: 0, picks: [{ ...picks[0] }] }] };
    expect(serializeLeagueDelta(same, prev).delta.teams).toBeUndefined();
  });
});
