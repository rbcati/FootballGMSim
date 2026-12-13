import { describe, expect, it } from 'vitest';
import { Utils } from '../../src/core/utils.js';
import {
  buildDraftPositionPlan,
  generateDraftClass,
  makePlayer,
  SPECIALIST_PROSPECT_OVR_CEILING,
} from '../../src/core/player.js';
import {
  computeCollegeProductionScore,
  getSpecialistDraftGuard,
  scoreDraftBoardEntry,
} from '../../src/core/draft/draftScouting.js';

const share = (plan, test) => plan.filter(test).length / plan.length;

describe('PR H: draft class composition', () => {
  it('over 500 seeded classes K+P stay under 5% and OL within 11-16%', () => {
    for (let seed = 1; seed <= 500; seed += 1) {
      Utils.setSeed(seed);
      const plan = buildDraftPositionPlan(250);
      expect(plan).toHaveLength(250);
      expect(share(plan, (p) => p === 'K' || p === 'P'), `seed ${seed} K+P`).toBeLessThan(0.05);
      const ol = share(plan, (p) => p === 'OL');
      expect(ol, `seed ${seed} OL`).toBeGreaterThanOrEqual(0.11);
      expect(ol, `seed ${seed} OL`).toBeLessThanOrEqual(0.16);
    }
  });

  it('is deterministic for a seed and keeps every position represented', () => {
    Utils.setSeed(77);
    const a = buildDraftPositionPlan(250);
    Utils.setSeed(77);
    const b = buildDraftPositionPlan(250);
    expect(a).toEqual(b);
    for (const pos of ['QB', 'RB', 'WR', 'TE', 'OL', 'DL', 'LB', 'CB', 'S', 'K', 'P']) expect(a).toContain(pos);
  });

  it('generated classes follow the plan and cap K/P prospects at the specialist ceiling', () => {
    for (const seed of [11, 12, 13]) {
      Utils.setSeed(seed);
      const cls = generateDraftClass(2030, { classSize: 250 });
      const kp = cls.filter((p) => p.pos === 'K' || p.pos === 'P');
      expect(kp.length / cls.length).toBeLessThan(0.05);
      for (const p of kp) expect(p.ovr).toBeLessThanOrEqual(SPECIALIST_PROSPECT_OVR_CEILING);
      const top32 = cls.slice(0, 32);
      expect(top32.filter((p) => p.pos === 'K' || p.pos === 'P').length).toBeLessThanOrEqual(1);
      expect(cls.filter((p) => p.pos === 'OL').length / cls.length).toBeGreaterThanOrEqual(0.11);
    }
  });

  it('never lowers a veteran kicker or punter: the ceiling is prospect-only', () => {
    Utils.setSeed(5);
    const vets = Array.from({ length: 20 }, () => makePlayer('K', 30, 92));
    expect(Math.max(...vets.map((p) => p.ovr))).toBeGreaterThan(SPECIALIST_PROSPECT_OVR_CEILING);
    const punters = Array.from({ length: 20 }, () => makePlayer('P', 30, 92));
    expect(Math.max(...punters.map((p) => p.ovr))).toBeGreaterThan(SPECIALIST_PROSPECT_OVR_CEILING);
  });
});

describe('PR H: college production is position-neutral', () => {
  it('OL/K/P with no TD stat sit on the neutral baseline, not 5-13 below a QB', () => {
    const ol = computeCollegeProductionScore('OL', { games: 12, starts: 12 });
    const k = computeCollegeProductionScore('K', { games: 12, starts: 12 });
    const qb = computeCollegeProductionScore('QB', { games: 12, passTD: 24 });
    expect(Math.abs(ol - qb)).toBeLessThanOrEqual(4);
    expect(k).toBe(ol);
  });
});

describe('PR H: board scoring and specialist guard', () => {
  const team = { id: 1 };
  const base = { ovr: 74, potential: 78, schemeFit: 65, collegeProductionScore: 29, combineResults: { fortyTime: 4.9, verticalLeap: 30, agility: 7.4 }, interviewReport: { riskScore: 30 } };

  it('a top OL outranks a comparable K or P', () => {
    const ol = scoreDraftBoardEntry({ ...base, pos: 'OL', combineResults: { ...base.combineResults, fortyTime: 5.2 } }, team, { round: 5, teamNeeds: {}, rosterCounts: {} });
    const k = scoreDraftBoardEntry({ ...base, pos: 'K' }, team, { round: 5, teamNeeds: {}, rosterCounts: {} });
    const p = scoreDraftBoardEntry({ ...base, pos: 'P' }, team, { round: 5, teamNeeds: {}, rosterCounts: {} });
    expect(ol.score).toBeGreaterThan(k.score + 30);
    expect(ol.score).toBeGreaterThan(p.score + 30);
  });

  it('judges the 40-time against the position baseline (a 5.2 OL is not penalised)', () => {
    const slowOl = scoreDraftBoardEntry({ ...base, pos: 'OL', combineResults: { ...base.combineResults, fortyTime: 5.2 } }, team, { round: 5 });
    const slowWr = scoreDraftBoardEntry({ ...base, pos: 'WR', combineResults: { ...base.combineResults, fortyTime: 5.2 } }, team, { round: 5 });
    expect(slowOl.score).toBeGreaterThan(slowWr.score);
  });

  it('never drafts a K/P in Rounds 1-2, even with no K/P on the roster', () => {
    for (const round of [1, 2]) for (const pos of ['K', 'P']) {
      expect(getSpecialistDraftGuard({ pos, round, rosterCounts: {} }).blocked, `${pos} R${round}`).toBe(true);
      expect(scoreDraftBoardEntry({ ...base, pos }, team, { round, rosterCounts: {} }).blocked).toBe(true);
    }
  });

  it('blocks a K/P in Rounds 3-4 when the team already has one; Round 3 penalises even without', () => {
    for (const round of [3, 4]) for (const pos of ['K', 'P']) {
      expect(getSpecialistDraftGuard({ pos, round, rosterCounts: { [pos]: 1 } }).blocked, `${pos} R${round} has`).toBe(true);
    }
    expect(getSpecialistDraftGuard({ pos: 'K', round: 3, rosterCounts: {} })).toMatchObject({ blocked: false, penalty: 80 });
    expect(getSpecialistDraftGuard({ pos: 'K', round: 4, rosterCounts: {} }).blocked).toBe(false);
  });

  it('does not touch non-specialists', () => {
    expect(getSpecialistDraftGuard({ pos: 'QB', round: 1 })).toEqual({ blocked: false, penalty: 0 });
  });
});
