/**
 * PR J2b — Day-0 contract length capped by age (30-31: 4 years, 32-33: 3,
 * 34+: 2) by remapping the one existing years draw. The pins were measured on
 * e078dc0f (the PR's base): everything generated around the length, and the RNG
 * state left behind, must be byte-identical to it.
 */
import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { calculateExtensionDemand, dayZeroMaxContractYears, generateContract, makePlayer } from '../../src/core/player.js';
import { Utils } from '../../src/core/utils.js';

const POSITIONS = ['QB', 'RB', 'WR', 'TE', 'OL', 'DL', 'LB', 'CB', 'S', 'K', 'P'];

/** e078dc0f: [RNG state after the league, sha256 of the generated rows, next draw after the extension run]. */
const BASE = {
  1684: [-510978909, '29bfeb28700b9ee6a3b7c936ab1aab0d989b0998d61be19e951cee1e6b0992d0', 0.368754378054291],
  20260613: [-738908468, '91eceeec511d7f98d6278ace490d75ca88ba939744638ce1f74cf7a331dd4774', 0.031710681738331914],
};

function league(seed) {
  Utils.setSeed(seed);
  const players = [];
  for (const pos of POSITIONS) {
    for (let age = 21; age <= 35; age += 1) {
      for (let i = 0; i < 12; i += 1) players.push(makePlayer(pos, age, 60 + ((i * 7 + age) % 36)));
    }
  }
  return players;
}

describe('PR J2b Day-0 contract lengths', () => {
  it('caps by age: 5 under 30, then 4, 3 and 2', () => {
    expect([21, 29, 30, 31, 32, 33, 34, 35, 40].map(dayZeroMaxContractYears)).toEqual([5, 5, 4, 4, 3, 3, 2, 2, 2]);
    expect(dayZeroMaxContractYears(null)).toBe(5);
  });

  for (const seed of [1684, 20260613]) {
    it(`seed ${seed}: lengths respect the caps and still use the full range below them`, () => {
      const byCap = { 5: new Set(), 4: new Set(), 3: new Set(), 2: new Set() };
      for (const p of league(seed)) {
        byCap[dayZeroMaxContractYears(p.age)].add(p.contract.years);
        expect(p.years).toBe(p.contract.years);
        expect(p.yearsTotal).toBe(p.contract.years);
        expect(p.signingBonus).toBe(0);
      }
      for (const [cap, seen] of Object.entries(byCap)) {
        expect([...seen].sort()).toEqual(Array.from({ length: Number(cap) }, (_, i) => i + 1));
      }
    });

    it(`seed ${seed}: salary, ratings and RNG end-state are byte-identical to e078dc0f`, () => {
      const rows = league(seed).map((p) => [p.id, p.pos, p.age, p.ovr, p.potential, p.baseAnnual, p.signingBonus, p.morale, p.devTrait, p.scoutedOvr]);
      expect(Utils.getSeed()).toBe(BASE[seed][0]);
      expect(createHash('sha256').update(JSON.stringify(rows)).digest('hex')).toBe(BASE[seed][1]);
    });

    it(`seed ${seed}: calculateExtensionDemand leaves the RNG where e078dc0f left it`, () => {
      Utils.setSeed(seed);
      for (const pos of [...POSITIONS, 'EDGE', 'OT']) {
        for (let age = 21; age <= 35; age += 1) calculateExtensionDemand({ id: `${pos}${age}`, pos, age, ovr: 60 + age });
      }
      expect(Utils.random()).toBe(BASE[seed][2]);
    });
  }

  it('the length is the same draw, clamped: age changes years only', () => {
    for (let seed = 1; seed <= 300; seed += 1) {
      const at = (age) => { Utils.setSeed(seed); const c = generateContract(84, 'WR', age); return { ...c, end: Utils.getSeed() }; };
      const young = at(25);
      for (const age of [30, 32, 34]) {
        const old = at(age);
        expect(old.years).toBe(Math.min(young.years, dayZeroMaxContractYears(age)));
        expect(old.salary).toBe(young.salary);
        expect(old.end).toBe(young.end);
      }
    }
  });

  it('draws exactly three random numbers per generated contract', () => {
    for (const pos of ['WR', 'EDGE', 'OT', 'P']) {
      Utils.setSeed(99);
      for (let i = 0; i < 3; i += 1) Utils.random();
      const expected = Utils.getSeed();
      Utils.setSeed(99);
      generateContract(84, pos, 34);
      expect(Utils.getSeed(), pos).toBe(expected);
    }
  });
});
