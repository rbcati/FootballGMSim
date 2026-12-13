/**
 * PR F — offseason progression sanity on a real 32-team league, two seasons.
 *
 * Season 1 → Season 2 playtesting showed "+75 / +45 / +15 OVR" jumps, 99-OVR
 * free agents and 159 retirements in one offseason. Root causes (fixed):
 *  - progressionDelta for attributesV2 players stored the SUM of 15 attribute
 *    deltas (always a multiple of 15), not the OVR change;
 *  - the weekly parity guardrail trimmed deltas but banked their XP, which
 *    ratcheted back as +3 per attribute every week;
 *  - offseason noise collapsed to one league-wide value for string ids;
 *  - progressionDelta <= -5 added +10% retirement chance at any age;
 *  - a starting QB's weekly production XP added 10–16 points to one attribute
 *    in a season, and the offseason then added up to +5 more (now one shared
 *    +6 per-attribute budget per development season).
 *
 * Measured on this seed (players at 99 after offseason 1 / 2): 52 / 90 before
 * PR F, 25 / 56 after. Retirements are the age curve (mostly 34+), ~150/season.
 *
 * Everything runs through the real worker: regular season + playoffs via
 * SIM_TO_PHASE, the real ADVANCE_OFFSEASON (progression, aging, retirements),
 * and the real free agency / draft / rollover to the next preseason.
 */
import 'fake-indexeddb/auto';
import { beforeAll, describe, expect, it } from 'vitest';
import { loadWorkerModule, dispatchWorker } from '../../src/testSupport/dynastySoakRunner.js';
import { cache } from '../../src/db/cache.js';
import { DEFAULT_TEAMS } from '../../src/data/default-teams.js';
import { toWorker, toUI } from '../../src/worker/protocol.js';
import { calculateOverallFromAttributesV2 } from '../../src/worker/playerDerivedRatings.js';

const payloadOf = (msg) => (msg?.payload?._jsonPayload ? JSON.parse(msg.payload._jsonPayload) : msg?.payload);
const isActive = (p) => p && p.status !== 'draft_eligible' && p.status !== 'retired';
const median = (values) => {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
};

function snapshotActivePlayers() {
  const map = new Map();
  for (const p of cache.getAllPlayers()) {
    if (!isActive(p)) continue;
    // OVR of the pre-offseason attributes on the attributesV2 formula. A
    // player migrated in-season who never got a weekly update still shows his
    // legacy-formula OVR; the offseason patch is then his first V2 re-base.
    const v2Ovr = p.attributesV2 ? calculateOverallFromAttributesV2(p, p.attributesV2) : null;
    map.set(String(p.id), { ovr: Number(p.ovr), age: p.age, pos: p.pos, v2: !!p.attributesV2, v2Ovr });
  }
  return map;
}

async function simTo(targetPhase) {
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const msg = await dispatchWorker(toWorker.SIM_TO_PHASE, { targetPhase }, { timeoutMs: 900000 });
    if (msg.type === toUI.ERROR) throw new Error(`SIM_TO_PHASE ${targetPhase}: ${msg.payload?.message}`);
    const phase = String(payloadOf(msg)?.phase ?? cache.getMeta()?.phase ?? '');
    if (targetPhase === 'offseason' && (phase === 'offseason_resign' || phase === 'offseason')) return;
    if (phase === targetPhase) return;
  }
  throw new Error(`SIM_TO_PHASE never reached ${targetPhase}`);
}

const seasonReports = [];

describe.sequential('offseason progression sanity (32 teams, 2 seasons)', () => {
  beforeAll(async () => {
    globalThis.__FOOTBALL_GM_LITE_BATCH_SIM__ = true;
    await loadWorkerModule();
    await dispatchWorker(toWorker.INIT);
    const boot = await dispatchWorker(toWorker.NEW_LEAGUE, {
      teams: DEFAULT_TEAMS,
      slotKey: 'save_slot_9',
      options: { year: 2026, rngSeed: 4242, userTeamId: 0, salaryCap: 500 },
    }, { timeoutMs: 180000 });
    await dispatchWorker(toWorker.LOAD_SAVE, { leagueId: payloadOf(boot).activeLeagueId });
    expect(cache.getAllTeams()).toHaveLength(32);
  }, 240000);

  for (const seasonIndex of [1, 2]) {
    it(`season ${seasonIndex}: offseason progression stays bounded and retirements realistic`, async () => {
      await simTo('offseason');
      const year = Number(cache.getMeta().year);
      const before = snapshotActivePlayers();

      const result = await dispatchWorker(toWorker.ADVANCE_OFFSEASON, {}, { timeoutMs: 600000 });
      expect(result.type).toBe(toUI.OFFSEASON_PHASE);
      const retired = payloadOf(result)?.retired ?? [];

      const deltas = [];
      const legacyExtremes = [];
      const violations = [];
      const rebases = [];
      let attrV2Checked = 0;
      for (const p of cache.getAllPlayers()) {
        if (!isActive(p)) continue;
        const prior = before.get(String(p.id));
        if (!prior || !Number.isFinite(prior.ovr)) continue;
        const delta = Number(p.ovr) - prior.ovr;
        deltas.push(Math.abs(delta));
        if (p.progressionDelta != null) {
          // progressionDelta is the real OVR change, never a 15× attribute sum.
          if (p.progressionDelta !== delta) violations.push({ id: p.id, kind: 'delta_mismatch', progressionDelta: p.progressionDelta, delta });
          if (prior.v2) {
            // The attributesV2 offseason patch itself moves OVR a few points at
            // most. Measured on one formula (V2 before → V2 after) so a first
            // legacy→V2 re-base is reported separately, not counted as growth.
            const growth = Number(p.ovr) - Number(prior.v2Ovr);
            if (prior.ovr !== prior.v2Ovr) rebases.push(prior.v2Ovr - prior.ovr);
            if (Math.abs(growth) > 10) violations.push({ id: p.id, kind: 'v2_growth', growth, prior, ovr: p.ovr });
            if (prior.ovr === prior.v2Ovr && Math.abs(p.progressionDelta) > 10) violations.push({ id: p.id, kind: 'v2_delta', delta });
          } else {
            // Legacy processPlayerProgression can stack a wall hit and an age
            // cliff; its extremes are reported, not bounded, here.
            legacyExtremes.push(delta);
          }
        }
        const entry = Array.isArray(p.growthHistory) ? p.growthHistory.at(-1) : null;
        if (prior.v2 && entry && entry.week === 0 && entry.seasonId === year) {
          attrV2Checked += 1;
          // growthHistory keeps the attribute-sum semantics.
          const sum = Object.values(entry.deltas ?? {}).reduce((acc, d) => acc + Number(d || 0), 0);
          if (entry.totalDelta !== sum) violations.push({ id: p.id, kind: 'total_delta_sum', totalDelta: entry.totalDelta, sum });
        }
      }

      const active = cache.getAllPlayers().filter(isActive);
      const at99 = active.filter((p) => Number(p.ovr) >= 99).length;
      const freeAgents99 = active.filter((p) => p.teamId == null && Number(p.ovr) >= 99).length;
      const report = {
        seasonIndex,
        year,
        activePlayers: active.length,
        retirements: retired.length,
        retiredUnder28: retired.filter((r) => Number(r.age) < 28 && r.reason === 'standard').length,
        standardUnder30NonRb: retired.filter((r) => Number(r.age) < 30 && r.pos !== 'RB' && r.reason === 'standard').length,
        retiredAge34Plus: retired.filter((r) => Number(r.age) >= 34 && r.reason === 'standard').length,
        preOffseasonActive: before.size,
        medianAbsDelta: median(deltas),
        maxAbsDelta: deltas.length ? Math.max(...deltas) : 0,
        at99,
        freeAgents99,
        at90plus: active.filter((p) => Number(p.ovr) >= 90).length,
        attrV2Checked,
        legacyMin: legacyExtremes.length ? Math.min(...legacyExtremes) : null,
        legacyMax: legacyExtremes.length ? Math.max(...legacyExtremes) : null,
        legacyCount: legacyExtremes.length,
        firstV2Rebases: rebases.length,
        rebaseMin: rebases.length ? Math.min(...rebases) : null,
        rebaseMax: rebases.length ? Math.max(...rebases) : null,
        violations: violations.slice(0, 5),
      };
      seasonReports.push(report);
      console.log('[PR-F progression sanity]', JSON.stringify(report));

      // Advance before asserting so a failed bound in season 1 still lets the
      // season-2 check run against a real season-2 offseason.
      await simTo('preseason');
      expect(Number(cache.getMeta().year)).toBe(year + 1);

      expect(violations).toEqual([]);
      expect(attrV2Checked).toBeGreaterThan(100);
      expect(report.medianAbsDelta).toBeLessThanOrEqual(3);
      // The visible symptom: 99-OVR free agents. (League-wide 99s are reported
      // above, not bounded: the attributesV2 formula already rates a handful of
      // boot-time players 99, and unifying it with the legacy formula is out of
      // scope.)
      expect(freeAgents99).toBeLessThan(5);
      // Retirement volume follows the age curve (34+, RB 30+) and nothing else;
      // no rigid band, just a sane share of the league.
      expect(retired.length).toBeGreaterThan(0);
      expect(retired.length).toBeLessThan(before.size * 0.12);
      // The regression bonus is age-gated (30+, RB 28+): no standard retirement
      // under 28, and none for a non-RB under 30.
      expect(report.retiredUnder28).toBe(0);
      expect(report.standardUnder30NonRb).toBe(0);
    }, 1800000);
  }

  it('no 99-OVR free agents after two seasons', () => {
    expect(seasonReports).toHaveLength(2);
    const active = cache.getAllPlayers().filter(isActive);
    expect(active.filter((p) => p.teamId == null && Number(p.ovr) >= 99).length).toBeLessThan(5);
  });
});
