/**
 * PR G2 — AI free-agency bid/ask parity, price discovery and the offseason
 * roster guard (pure functions; no cache).
 *
 *   - buildFaDecisionAsk + displayedAsk.js share one Day 1–5 curve
 *     (1.00 / 0.94 / 0.88 / 0.82 / 0.75): the card ask on a day is the softened
 *     ask the player accepts that day, and an offer at or above it is not weak
 *     (compareLedgerOfferToDisplayedAsk is unchanged).
 *   - buildAIBidFromAsk: ask term, bonus scaled like salary, every posture at or
 *     above the day's floor; the only cap check is capHit ≤ spendableCap (no
 *     cap-percentage ceiling); a bid below the floor is skipped, never raised.
 *   - checkFaRosterGuard: positionCaps.js normalizer + 'offseason' row only,
 *     hard caps for every group, 90-man limit, same-day pending adds.
 */
import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

vi.mock('../../src/core/roster/positionCaps.js', async () => {
  const actual = await vi.importActual('../../src/core/roster/positionCaps.js');
  return { ...actual, getPositionCaps: vi.fn(actual.getPositionCaps) };
});

const positionCaps = await import('../../src/core/roster/positionCaps.js');
const {
  FA_PRICE_DISCOVERY_CURVE,
  faAskSofteningFactor,
  faPriceDiscoveryDay,
  faWeakFloorRatio,
  faContractTotal,
  buildFaDecisionAsk,
} = await import('../../src/core/freeAgency/faMarketPricing.js');
const { buildDisplayedFreeAgentAsk } = await import('../../src/core/freeAgency/displayedAsk.js');
const { createPendingOffer, compareLedgerOfferToDisplayedAsk } = await import('../../src/core/freeAgency/pendingOffers.js');
const {
  AI_POSTURE_BID_FACTORS,
  buildAIBidFromAsk,
  isAIPursuitCandidate,
  shouldAITeamPursuePlayer,
  getAIFaTargets,
} = await import('../../src/core/freeAgency/aiFaEngine.js');
const { checkFaRosterGuard, getFaRosterLimit, FA_ROSTER_TARGET } = await import('../../src/core/freeAgency/faRosterGuard.js');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (rel) => readFileSync(path.join(ROOT, rel), 'utf8');
const round1 = (n) => Math.round(n * 10) / 10;
const DAYS = [1, 2, 3, 4, 5];
const POSTURES = ['contender', 'playoff_hunt', 'middle', 'rebuild'];

function fa(overrides = {}) {
  return {
    id: 'fa1', name: 'Test FA', pos: 'WR', ovr: 82, age: 26, morale: 70,
    status: 'free_agent', teamId: null,
    contract: { baseAnnual: 6, years: 1, yearsTotal: 3, signingBonus: 0 },
    personality: { greed: 60, loyalty: 40, ambition: 55, patience: 50 },
    ...overrides,
  };
}
const playersAt = (pos, n, prefix = pos) => Array.from({ length: n }, (_, i) => ({ id: `${prefix}${i}`, pos }));

// ── Price-discovery curve ──────────────────────────────────────────────────────

describe('Day 1–5 price-discovery curve', () => {
  it('is exactly 1.00 / 0.94 / 0.88 / 0.82 / 0.75 and holds the last step', () => {
    expect([...FA_PRICE_DISCOVERY_CURVE]).toEqual([1.0, 0.94, 0.88, 0.82, 0.75]);
    expect(DAYS.map(faAskSofteningFactor)).toEqual([1.0, 0.94, 0.88, 0.82, 0.75]);
    expect(faAskSofteningFactor(6)).toBe(0.75);
    expect(faAskSofteningFactor(null)).toBe(1);
    expect(faAskSofteningFactor(0)).toBe(1);
  });

  it('only softens while the league is in free agency', () => {
    expect(faPriceDiscoveryDay({ phase: 'free_agency', freeAgencyState: { day: 3 } })).toBe(3);
    expect(faPriceDiscoveryDay({ phase: 'offseason_resign', freeAgencyState: { day: 3 } })).toBeNull();
    expect(faPriceDiscoveryDay({ phase: 'regular' })).toBeNull();
  });

  it('buildFaDecisionAsk: Day N annual/bonus = Day-1 ask × step, term unchanged', () => {
    const player = fa();
    const day1 = buildFaDecisionAsk(player, { pool: [player], day: 1 }).ask;
    for (const day of DAYS) {
      const { ask, softening, askTotal } = buildFaDecisionAsk(player, { pool: [player], day });
      const f = FA_PRICE_DISCOVERY_CURVE[day - 1];
      expect(softening).toBe(f);
      expect(ask.baseAnnual).toBe(round1(day1.baseAnnual * f));
      expect(ask.signingBonus).toBe(round1(day1.signingBonus * f));
      expect(ask.yearsTotal).toBe(day1.yearsTotal);
      expect(askTotal).toBeCloseTo(faContractTotal(ask), 6);
    }
    // No FA day (in-season path): the undiscounted ask.
    expect(buildFaDecisionAsk(player, { pool: [player] }).ask).toEqual(day1);
  });

  it('weak floor ratios match evaluateOffers (0.7392 / 0.6804 / 0.6216)', () => {
    expect(faWeakFloorRatio(1)).toBeCloseTo(0.88 * 0.84, 10);
    expect(faWeakFloorRatio(2)).toBeCloseTo(0.81 * 0.84, 10);
    expect(faWeakFloorRatio(3)).toBeCloseTo(0.74 * 0.84, 10);
    expect(faWeakFloorRatio(5)).toBeCloseTo(0.74 * 0.84, 10);
  });
});

// ── Card parity (displayedAsk.js) ─────────────────────────────────────────────

describe('card ask = accepted ask on every FA day', () => {
  const ctx = { marketHeat: 1.1, inflationMult: 1.02, teamSuccess: 0.55, franchiseReputation: null, currentSeason: 1 };

  it('displayedAsk shows the exact 1.00 / 0.94 / 0.88 / 0.82 / 0.75 softened ask', () => {
    const player = fa();
    const day1 = buildDisplayedFreeAgentAsk(player, { ...ctx, faDay: 1 });
    const none = buildDisplayedFreeAgentAsk(player, { ...ctx });
    expect(none.ask).toEqual(day1.ask); // outside FA / Day 1: unchanged
    for (const day of DAYS) {
      const { ask, baseAsk } = buildDisplayedFreeAgentAsk(player, { ...ctx, faDay: day });
      const f = FA_PRICE_DISCOVERY_CURVE[day - 1];
      expect(ask.baseAnnual).toBe(round1(day1.ask.baseAnnual * f));
      expect(ask.signingBonus).toBe(round1(day1.ask.signingBonus * f));
      expect(ask.yearsTotal).toBe(day1.ask.yearsTotal);
      expect(baseAsk.signingBonus).toBe(round1(day1.baseAsk.signingBonus * f));
      expect(baseAsk.yearsTotal).toBe(day1.baseAsk.yearsTotal);
    }
  });

  it('an offer at or above the ask shown that day is not weak (ledger compare unchanged)', () => {
    const player = fa();
    for (const day of DAYS) {
      const { ask } = buildDisplayedFreeAgentAsk(player, { ...ctx, faDay: day });
      const snapshot = { baseAnnual: ask.baseAnnual, yearsTotal: ask.yearsTotal, signingBonus: ask.signingBonus };
      const atAsk = { baseAnnual: ask.baseAnnual, yearsTotal: ask.yearsTotal, signingBonus: 0 };
      const ledger = [createPendingOffer({ playerId: player.id, teamId: 0, contract: atAsk, day, demandSnapshot: snapshot, createdAt: 1 })];
      const cmp = compareLedgerOfferToDisplayedAsk(ledger, player.id, 0, atAsk);
      expect(cmp.meetsDisplayedAsk).toBe(true);
      expect(cmp.isWeak).toBe(false);
    }
  });

  it('the pending-offer snapshot source passes the FA day to displayedAsk (worker + GET_FREE_AGENTS)', () => {
    const worker = read('src/worker/worker.js');
    const snap = worker.slice(worker.indexOf('function buildDemandSnapshotForOffer('), worker.indexOf('function buildDemandSnapshotForOffer(') + 2500);
    expect(snap).toContain('faDay: faPriceDiscoveryDay(meta)');
    const handlers = read('src/worker/handlers/freeAgencyHandlers.js');
    expect(handlers).toContain('faDay: faAskDay');
    expect(handlers).toContain('const faAskDay = faPriceDiscoveryDay(meta);');
  });

  it('the immediate user-offer decision (evaluatePlayerOfferDecision) uses the same day-softened decision ask', () => {
    const worker = read('src/worker/worker.js');
    const start = worker.indexOf('function evaluatePlayerOfferDecision(');
    const body = worker.slice(start, start + 1200);
    expect(body).toMatch(/buildFaDecisionAsk\(player, \{\s*pool: freeAgents,\s*day: faPriceDiscoveryDay\(liveMeta \?\? cache\.getMeta\(\)\)/);
    expect(body).not.toContain('buildDemandFromProfile(');
  });
});

// ── Bid construction parity ───────────────────────────────────────────────────

describe('buildAIBidFromAsk: bid/ask parity', () => {
  const team = { id: 7, name: 'Bidders' };

  it('ages 22–35 × every bidding posture × Days 1–5: ask term, scaled bonus, total ≥ day floor', () => {
    for (let age = 22; age <= 35; age += 1) {
      const player = fa({ age, ovr: 84 });
      for (const day of DAYS) {
        const { ask, askTotal } = buildFaDecisionAsk(player, { pool: [player], day });
        for (const posture of POSTURES) {
          const mult = AI_POSTURE_BID_FACTORS[posture].bidMultiplier;
          const bid = buildAIBidFromAsk(team, player, ask, { posture, spendableCap: 1000, floorRatio: faWeakFloorRatio(day) });
          expect(bid.skipped).toBe(false);
          expect(bid.years).toBe(ask.yearsTotal);
          expect(bid.signingBonus).toBe(round1(ask.signingBonus * mult));
          expect(bid.amount).toBe(Math.max(0.75, round1(ask.baseAnnual * mult)));
          expect(bid.totalValue).toBeGreaterThanOrEqual(askTotal * faWeakFloorRatio(day) - 1e-9);
          expect(bid.capHit).toBeCloseTo(bid.amount + bid.signingBonus / bid.years, 9);
        }
      }
    }
  });

  it('a bid whose cap hit exceeds the spendable cap is skipped (not scaled down)', () => {
    const ask = { baseAnnual: 10, yearsTotal: 3, signingBonus: 3 }; // contender bid: 10.5 + 3.2/3 ≈ 11.57
    const bid = buildAIBidFromAsk(team, fa(), ask, { posture: 'contender', spendableCap: 11.5, floorRatio: faWeakFloorRatio(1) });
    expect(bid.capHit).toBeGreaterThan(11.5);
    expect(bid.skipped).toBe(true);
    expect(bid.reason).toBe('over_spendable_cap');
    // Full ask-scaled terms: nothing was shrunk to fit.
    expect(bid.amount).toBe(10.5);
    expect(bid.signingBonus).toBe(3.2);
    expect(bid.years).toBe(3);
  });

  it('a bid whose cap hit fits the spendable cap is allowed even above 35% of it', () => {
    const ask = { baseAnnual: 10, yearsTotal: 3, signingBonus: 3 };
    for (const spendable of [11.6, 15, 25]) {
      const bid = buildAIBidFromAsk(team, fa(), ask, { posture: 'contender', spendableCap: spendable, floorRatio: faWeakFloorRatio(1) });
      expect(bid.capHit).toBeLessThanOrEqual(spendable);
      expect(bid.capHit).toBeGreaterThan(spendable * 0.35);
      expect(bid.skipped).toBe(false);
      expect(bid.reason).toBeNull();
      expect(bid.amount).toBe(10.5);
      expect(bid.signingBonus).toBe(3.2);
    }
    // Exactly at the spendable cap is allowed.
    const exact = buildAIBidFromAsk(team, fa(), { baseAnnual: 10, yearsTotal: 2, signingBonus: 0 }, { posture: 'middle', spendableCap: 9.6, floorRatio: faWeakFloorRatio(1) });
    expect(exact.capHit).toBeCloseTo(9.6, 9);
    expect(exact.skipped).toBe(false);
  });

  it('a bid below the acceptable floor is skipped, never raised by a 0.85× override', () => {
    // The bid ask is below the floor ask (e.g. a floor measured on a dearer ask):
    // middle 0.96 × 6.0 × 2 = 11.6 total < 0.7392 × 20 = 14.8 → skipped.
    const bidAsk = { baseAnnual: 6, yearsTotal: 2, signingBonus: 0 };
    const floorAsk = { baseAnnual: 10, yearsTotal: 2, signingBonus: 0 };
    const bid = buildAIBidFromAsk(team, fa(), bidAsk, { posture: 'middle', spendableCap: 1000, floorRatio: faWeakFloorRatio(1), floorAsk });
    expect(bid.skipped).toBe(true);
    expect(bid.reason).toBe('below_floor');
    expect(bid.amount).toBe(5.8); // round1(6 × 0.96): not lifted to 0.85 × 10
    expect(bid.amount).toBeLessThan(0.85 * floorAsk.baseAnnual);
    // No 0.85× floor and no percentage clamp in the bid builder's source.
    const engine = read('src/core/freeAgency/aiFaEngine.js');
    const builder = engine.slice(engine.indexOf('export function buildAIBidFromAsk('), engine.indexOf('// ── resolvePlayerChoice'));
    expect(builder).not.toMatch(/0\.85/);
    expect(builder).not.toMatch(/0\.35|CAP_CONCENTRATION/);
    expect(engine).not.toMatch(/AI_BID_CAP_CONCENTRATION|\* 0\.35/);
  });

  it('bid gate uses the bid cap hit, not 1.05× the full ask', () => {
    // Full ask annual 10 → the old gate needed 10.5 of cap space. The day-5
    // softened ask (7.5) bid at a middle posture fits a 25.0 spendable cap,
    // and the gate compares 25.0 with the bid's own cap hit.
    const day1Ask = { baseAnnual: 10, yearsTotal: 2, signingBonus: 0 };
    const day5Ask = { baseAnnual: 7.5, yearsTotal: 2, signingBonus: 0 };
    const bid = buildAIBidFromAsk(team, fa(), day5Ask, { posture: 'middle', spendableCap: 25, floorRatio: faWeakFloorRatio(5) });
    expect(bid.skipped).toBe(false);
    expect(25 - bid.capHit).toBeGreaterThanOrEqual(0);
    expect(bid.capHit).toBeLessThan(day1Ask.baseAnnual * 1.05);
    // The worker's bid gate is literally `spendable - bid.capHit`.
    const worker = read('src/worker/worker.js');
    const inject = worker.slice(worker.indexOf('async function injectAIFaBids('), worker.indexOf('function emitFaCompetitionEvents('));
    expect(inject).toContain('if (spendable - bid.capHit < -0.001) continue;');
    expect(inject).not.toContain('* 1.05');
    expect(inject).not.toContain('shouldAITeamPursuePlayer');
  });

  it('isAIPursuitCandidate is shouldAITeamPursuePlayer without the cap test', () => {
    const team2 = { id: 3, wins: 9, losses: 8 };
    const ctx = { posture: 'contender', season: 2026, week: 1, scheme: 'BALANCED' };
    const p = fa({ ovr: 80 });
    expect(isAIPursuitCandidate(team2, p, ctx)).toBe(true);
    expect(shouldAITeamPursuePlayer(team2, p, 20, 20, ctx)).toBe(false); // old cap gate still there for legacy callers
    expect(isAIPursuitCandidate(team2, fa({ ovr: 60 }), ctx)).toBe(false);
    expect(isAIPursuitCandidate(team2, p, { ...ctx, posture: 'seller' })).toBe(false);
  });
});

// ── FA roster guard ───────────────────────────────────────────────────────────

describe('checkFaRosterGuard: hard offseason caps + 90-man limit', () => {
  it('reads only the offseason row and the 90-man limit', () => {
    positionCaps.getPositionCaps.mockClear();
    checkFaRosterGuard([], fa({ pos: 'QB' }));
    expect(FA_ROSTER_TARGET).toBe('offseason');
    expect(getFaRosterLimit()).toBe(90);
    expect(positionCaps.getPositionCaps).toHaveBeenCalledWith('offseason');
    expect(positionCaps.getPositionCaps.mock.calls.some(([t]) => t === 'regular')).toBe(false);
  });

  it('OT / OG / C count as OL; DE / DT / EDGE count as DL (never DL_EDGE)', () => {
    const caps = positionCaps.getPositionCaps('offseason');
    const ol = [...playersAt('OT', 6), ...playersAt('OG', 6), ...playersAt('C', caps.OL - 12)];
    expect(checkFaRosterGuard(ol, { pos: 'OL' })).toMatchObject({ allowed: false, reason: 'position_cap', group: 'OL', count: caps.OL });
    expect(checkFaRosterGuard(ol, { pos: 'OT' }).group).toBe('OL');
    const dl = [...playersAt('DE', 6), ...playersAt('DT', 6), ...playersAt('EDGE', caps.DL - 12)];
    const edge = checkFaRosterGuard(dl, { pos: 'EDGE' });
    expect(edge).toMatchObject({ allowed: false, group: 'DL', count: caps.DL });
    expect(checkFaRosterGuard([], { pos: 'DE' }).group).toBe('DL');
  });

  it('every group is hard-capped at its offseason cap (K and P at 2)', () => {
    const caps = positionCaps.getPositionCaps('offseason');
    expect(caps.K).toBe(2);
    expect(caps.P).toBe(2);
    for (const [group, cap] of Object.entries(caps)) {
      expect(checkFaRosterGuard(playersAt(group, cap - 1), { pos: group }).allowed).toBe(true);
      expect(checkFaRosterGuard(playersAt(group, cap), { pos: group })).toMatchObject({ allowed: false, reason: 'position_cap', cap });
    }
    // A second kicker is legal in the offseason (the 53-man 1 K row is not applied).
    expect(checkFaRosterGuard(playersAt('K', 1), { pos: 'K' }).allowed).toBe(true);
  });

  it('90-man limit, counting same-day pending adds', () => {
    const roster = [...playersAt('WR', 10), ...playersAt('LB', 10), ...playersAt('CB', 10), ...playersAt('OL', 16), ...playersAt('DL', 16),
      ...playersAt('RB', 8), ...playersAt('TE', 6), ...playersAt('S', 8), ...playersAt('QB', 4)]; // 88
    expect(roster).toHaveLength(88);
    expect(checkFaRosterGuard(roster, { pos: 'QB' }).allowed).toBe(true);
    const pending = [{ id: 'x', pos: 'WR' }];
    expect(checkFaRosterGuard(roster, { pos: 'K' }, { pendingAdds: pending }).allowed).toBe(true); // 89 → 90
    expect(checkFaRosterGuard(roster, { pos: 'K' }, { pendingAdds: [...pending, { id: 'y', pos: 'CB' }] }))
      .toMatchObject({ allowed: false, reason: 'roster_limit', rosterSize: 90 });
    // Pending adds also count toward the group cap.
    expect(checkFaRosterGuard(playersAt('QB', 4), { pos: 'QB' }, { pendingAdds: [{ id: 'q', pos: 'QB' }] }).allowed).toBe(false);
  });

  it('getAIFaTargets drops players a team cannot add (rosterByTeamId given)', () => {
    const teams = [{ id: 1, wins: 10, losses: 7, capRoom: 50 }, { id: 2, wins: 10, losses: 7, capRoom: 50 }];
    const pool = [fa({ id: 'k1', pos: 'K', ovr: 90 }), fa({ id: 'w1', pos: 'WR', ovr: 90 })];
    const rosters = new Map([[1, playersAt('K', 2)], [2, playersAt('K', 1)]]);
    const result = getAIFaTargets(teams, pool, { userTeamId: 99 }, 2026, 1, { rosterByTeamId: rosters });
    expect(result.get(1).map((p) => p.id)).toEqual(['w1']);
    expect(result.get(2).map((p) => p.id).sort()).toEqual(['k1', 'w1']);
  });
});

// ── Static import / scope checks ──────────────────────────────────────────────

describe('static import checks: positionCaps.js is the only cap source in the live FA path', () => {
  it('faRosterGuard imports normalizePositionGroup / getPositionCaps only from positionCaps.js', () => {
    const src = read('src/core/freeAgency/faRosterGuard.js');
    expect(src).toMatch(/import \{ normalizePositionGroup, getPositionCaps \} from '\.\.\/roster\/positionCaps\.js';/);
    expect(src).not.toMatch(/marketRealismModel/);
    expect(src).not.toMatch(/getPositionCaps\(\s*['"]regular/);
    expect(src).toMatch(/getPositionCaps\(FA_ROSTER_TARGET\)/);
    expect(src).not.toMatch(/DL_EDGE/);
  });

  it('the live Day 1–5 path never uses marketRealismModel normalize, a second cap table, or the regular row', () => {
    for (const rel of ['src/core/freeAgency/aiFaEngine.js', 'src/core/freeAgency/faMarketPricing.js']) {
      const src = read(rel);
      expect(src).not.toMatch(/marketRealismModel/);
      expect(src).not.toMatch(/getPositionCaps\(/);
    }
    const ai = read('src/core/ai-logic.js');
    const proc = ai.slice(ai.indexOf('static async processFreeAgencyDay('), ai.indexOf('static evaluateOffers('));
    expect(proc).toContain('checkFaRosterGuard(');
    expect(proc).not.toMatch(/normalizePositionGroup\(|getPositionCaps\(|makeFreeAgencyOffers\(/);
    const worker = read('src/worker/worker.js');
    const inject = worker.slice(worker.indexOf('async function injectAIFaBids('), worker.indexOf('function emitFaCompetitionEvents('));
    expect(inject).toContain('checkFaRosterGuard(');
    expect(inject).not.toMatch(/normalizePositionGroup\(|getPositionCaps\(|'regular'/);
  });
});
