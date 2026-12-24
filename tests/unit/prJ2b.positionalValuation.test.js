/**
 * PR J2b — one positional multiplier table (contractModel.js) behind the
 * free-agent ask, the extension demand, the EDGE/OT salary bands and trade
 * value, in the engine and in the UI copies. It prices players only: ratings,
 * the cap-room preview and the rookie-reserve row never see it.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { getPositionalMultiplier, getPremiumPositionInfo } from '../../src/core/contractModel.js';
import { calculateExtensionDemand, generateContract, makePlayer } from '../../src/core/player.js';
import { buildFaDecisionAsk } from '../../src/core/freeAgency/faMarketPricing.js';
import { buildDisplayedFreeAgentAsk } from '../../src/core/freeAgency/displayedAsk.js';
import { buildContractProfile, buildDemandFromProfile, computeMarketHeat } from '../../src/core/contract-market.js';
import { ensurePersonalityProfile } from '../../src/core/development/personalitySystem.js';
import { getExpectedTradeAav, getPlayerAssetValue } from '../../src/core/trades/assetValuation.js';
import { playerAssetValue } from '../../src/ui/utils/tradeFinder.js';
import { playerTradeValue } from '../../src/ui/components/TradeCenter.jsx';
import { resolveDisplayedAskAnnual } from '../../src/ui/components/FreeAgency.jsx';
import { computeFaCapBreakdown } from '../../src/ui/utils/freeAgencyCapContext.js';
import { Utils } from '../../src/core/utils.js';

const TABLE = {
  QB: 1.75, EDGE: 1.22, DL: 1.16, OT: 1.16, WR: 1.14, OL: 1.12, CB: 1.12,
  TE: 0.92, LB: 0.86, S: 0.84, RB: 0.78, K: 0.34, P: 0.34,
};
const POSITIONS = Object.keys(TABLE);
/** Dearest first. Positions in one group share a multiplier: those ties are intended. */
const ORDER = [['QB'], ['EDGE'], ['DL', 'OT'], ['WR'], ['OL', 'CB'], ['TE'], ['LB'], ['S'], ['RB'], ['K', 'P']];
const OVRS = [70, 80, 90, 95];
const AGES = [25, 30];
const mean = (a) => a.reduce((s, v) => s + v, 0) / a.length;

const player = (pos, ovr, age = 27, extra = {}) => ({
  id: 'p1', name: 'Test Player', pos, ovr, potential: ovr, age, morale: 70, schemeFit: 65,
  contract: { baseAnnual: 0.8, years: 1, yearsTotal: 1, signingBonus: 0 }, ...extra,
});
const faAsk = (pos, ovr, age, extra) => {
  const p = player(pos, ovr, age, extra);
  // Same market heat for every position, so only the position's price differs.
  return buildFaDecisionAsk(p, { pool: Array.from({ length: 24 }, (_, i) => ({ id: `x${i}`, pos, ovr: 76 })), day: 1 }).ask.baseAnnual;
};
/** Mean over fixed seeds: every position sees the same salary draws. */
const extension = (pos, ovr, age) => mean(Array.from({ length: 60 }, (_, seed) => {
  Utils.setSeed(seed * 7919 + 1);
  return calculateExtensionDemand(player(pos, ovr, age)).baseAnnual;
}));
const tradePlayer = (pos, ovr, age) => player(pos, ovr, age, { contract: { baseAnnual: 5, years: 3, yearsTotal: 3, signingBonus: 0 } });
const VALUATIONS = {
  'FA ask': faAsk,
  'extension demand': extension,
  'trade value (engine)': (pos, ovr, age) => getPlayerAssetValue(tradePlayer(pos, ovr, age)),
  'trade value (Trade Finder)': (pos, ovr, age) => playerAssetValue(tradePlayer(pos, ovr, age)),
  'trade value (Trade Center)': (pos, ovr, age) => playerTradeValue(tradePlayer(pos, ovr, age)),
  'fallback ask (Free Agency screen)': (pos, ovr, age) => resolveDisplayedAskAnnual({ pos, ovr, age }),
};

describe('the shared table', () => {
  it('holds the approved numbers, with DL = OT and OL = CB', () => {
    for (const pos of POSITIONS) {
      expect(getPositionalMultiplier(pos), pos).toBe(TABLE[pos]);
      expect(getPremiumPositionInfo(pos).multiplier, pos).toBe(TABLE[pos]);
    }
    expect(getPositionalMultiplier('DL')).toBe(getPositionalMultiplier('OT'));
    expect(getPositionalMultiplier('OL')).toBe(getPositionalMultiplier('CB'));
  });

  it('resolves position labels that have no row of their own', () => {
    expect(getPositionalMultiplier('LT')).toBe(TABLE.OT);
    expect(getPositionalMultiplier('C')).toBe(TABLE.OL);
    expect(getPositionalMultiplier('DT')).toBe(TABLE.DL);
    expect(getPositionalMultiplier('edge')).toBe(TABLE.EDGE);
    expect(getPositionalMultiplier(undefined)).toBe(1);
  });

  it('is the only positional table left in the valuation paths and their UI copies', () => {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
    for (const file of [
      'src/core/contract-market.js', 'src/core/player.js', 'src/core/trades/assetValuation.js',
      'src/ui/utils/tradeFinder.js', 'src/ui/components/TradeCenter.jsx', 'src/ui/components/FreeAgency.jsx',
    ]) {
      const src = readFileSync(path.join(root, file), 'utf8');
      expect(src, file).toMatch(/import \{ getPositionalMultiplier \} from ["'][./]+(core\/)?contractModel\.js["']/);
      expect(src, file).not.toMatch(/QB: [12]\.\d/);
    }
  });
});

describe('70 / 80 / 90 / 95 ordering matrix', () => {
  for (const [name, valueOf] of Object.entries(VALUATIONS)) {
    for (const age of AGES) {
      it(`${name}, age ${age}: QB > EDGE > DL = OT > WR > OL = CB > TE > LB > S > RB > K/P`, () => {
        for (const ovr of OVRS) {
          const rows = ORDER.map((group) => group.map((pos) => valueOf(pos, ovr, age)));
          for (const row of rows) for (const v of row) expect(v).toBe(row[0]);
          for (let i = 1; i < rows.length; i += 1) {
            const label = `${ORDER[i - 1]} vs ${ORDER[i]} at ${ovr}`;
            expect(rows[i - 1][0], label).toBeGreaterThan(rows[i][0]);
          }
        }
      });
    }
  }
});

describe('specialists and edge rushers / tackles', () => {
  it('K and P price at 0.34 of the same talent, not at the old fallbacks', () => {
    for (const ovr of [80, 90, 95]) {
      for (const pos of ['K', 'P']) {
        expect(faAsk(pos, ovr, 27) / faAsk('LB', ovr, 27)).toBeCloseTo(TABLE.K / TABLE.LB, 1);
        expect(extension(pos, ovr, 27) / extension('LB', ovr, 27)).toBeCloseTo(TABLE.K / TABLE.LB, 1);
        expect(getPlayerAssetValue(tradePlayer(pos, ovr, 27))).toBeLessThan(0.5 * getPlayerAssetValue(tradePlayer('LB', ovr, 27)));
      }
    }
    expect(getExpectedTradeAav({ pos: 'K', ovr: 90 })).toBeCloseTo(32 * 0.72 * 0.34, 10);
  });

  it('EDGE and OT rise with OVR instead of collapsing to ~$4.5M', () => {
    for (const pos of ['EDGE', 'OT']) {
      expect(extension(pos, 80, 27)).toBeGreaterThan(12);
      expect(extension(pos, 90, 27)).toBeGreaterThan(extension(pos, 80, 27) * 1.3);
      const day0 = (ovr) => mean(Array.from({ length: 60 }, (_, s) => { Utils.setSeed(s * 101 + 3); return generateContract(ovr, pos).salary; }));
      expect(day0(80)).toBeGreaterThan(10);
      expect(day0(90)).toBeGreaterThan(18);
    }
  });

  it('no demand falls under the $0.8M floor', () => {
    for (let seed = 0; seed < 200; seed += 1) {
      Utils.setSeed(seed);
      expect(calculateExtensionDemand(player('P', 55, 27), 'Easy').baseAnnual).toBeGreaterThanOrEqual(0.8);
    }
  });
});

describe('what the table must not touch', () => {
  it('ratings: pricing a player changes no OVR, and generated OVRs are not discounted', () => {
    for (const pos of POSITIONS) {
      const p = player(pos, 90, 27, { displayOvr: 90, trueOvr: 90 });
      buildFaDecisionAsk(p, { day: 1 });
      calculateExtensionDemand(p);
      getPlayerAssetValue(p);
      playerAssetValue(p);
      playerTradeValue(p);
      expect([p.ovr, p.displayOvr, p.trueOvr, p.potential], pos).toEqual([90, 90, 90, 90]);
    }
    Utils.setSeed(1684);
    for (const pos of ['K', 'P']) {
      const made = Array.from({ length: 40 }, () => makePlayer(pos, 27, 88));
      expect(mean(made.map((p) => p.ovr)), pos).toBeGreaterThan(80);
      for (const p of made) expect(p.displayOvr).toBe(p.ovr);
    }
  });

  it('a salary already signed: the ask never rescales it', () => {
    for (const pos of ['K', 'RB', 'LB', 'QB']) {
      const signed = (annual) => faAsk(pos, 60, 27, { contract: { baseAnnual: annual, years: 1, yearsTotal: 1, signingBonus: 0 } });
      expect(signed(20) / signed(10), pos).toBeCloseTo(2, 1);
      expect(signed(20), pos).toBe(faAsk('WR', 60, 27, { contract: { baseAnnual: 20, years: 1, yearsTotal: 1, signingBonus: 0 } }));
    }
  });

  it('the cap-room preview and the rookie-reserve row: same contract, same rows at every position', () => {
    const contract = { baseAnnual: 10, yearsTotal: 2, signingBonus: 4 };
    const rows = POSITIONS.map((pos) => computeFaCapBreakdown({
      capRoom: 50, contract, otherPending: 3, rookieReserve: 7.5, playerId: pos, player: { pos }, pos,
    }));
    for (const row of rows) {
      expect(row).toEqual({ capRoom: 50, capHit: 12, roomAfterSigning: 38, otherPending: 3, rookieReserve: 7.5, roomAfterReserves: 27.5 });
    }
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
    expect(readFileSync(path.join(root, 'src/ui/utils/freeAgencyCapContext.js'), 'utf8')).not.toMatch(/contractModel|PositionalMultiplier/);
  });
});

describe('age and parity', () => {
  it('same negotiating profile, age 25 or 30: identical ask and extension demand', () => {
    // Age may still move a player's own priorities (as before); the price itself ignores it.
    const personalityProfile = ensurePersonalityProfile(player('WR', 80, 25));
    for (const pos of POSITIONS) {
      for (const ovr of OVRS) {
        const profile = buildContractProfile(player(pos, ovr, 25));
        const ask = (age) => buildDemandFromProfile(player(pos, ovr, age), profile, { marketHeat: 1.1 }).baseAnnual;
        expect(ask(30), `${pos} ${ovr}`).toBe(ask(25));
        const demand = (age) => { Utils.setSeed(5); return calculateExtensionDemand(player(pos, ovr, age, { personalityProfile })).baseAnnual; };
        expect(demand(30), `${pos} ${ovr}`).toBe(demand(25));
      }
    }
  });

  it('the card ask equals the accepted ask at every position', () => {
    for (const pos of POSITIONS) {
      const p = player(pos, 84, 27, { morale: 70 });
      const pool = [p];
      for (const faDay of [1, 3, 5]) {
        const shown = buildDisplayedFreeAgentAsk(p, { marketHeat: computeMarketHeat(pos, pool), faDay }).baseAsk;
        const judged = buildFaDecisionAsk(p, { pool, day: faDay }).ask;
        expect([shown.baseAnnual, shown.signingBonus, shown.yearsTotal], pos).toEqual([judged.baseAnnual, judged.signingBonus, judged.yearsTotal]);
      }
    }
  });
});
