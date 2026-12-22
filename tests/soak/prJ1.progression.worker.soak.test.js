/**
 * PR J1 — attributesV2 conversion calibration, potential-capped growth and
 * age-aware Day-0 potential, through the real worker protocol: 32-team
 * Season 1 -> offseason -> free agency -> draft -> Season 2 Week 1 ->
 * Season 2 -> Season 2 offseason, on seeds 1684 and 20260613.
 *
 * Checkpoints: CP1 Season 1 Week 1 (Day 0), CP2 Season 1 end, CP3 Season 2
 * Week 1, CP4 Season 2 end.
 *
 * Structural invariants only (no 99-OVR or retirement quotas; those counts
 * are reported):
 *   - no rostered player reaches a development step (weekly evolution or the
 *     offseason progression pass) without attributesV2; only free agents who
 *     never make a game-day roster stay on the legacy path;
 *   - the first attributesV2-driven overall of each converted player moves
 *     its displayed overall by a per-position mean within +/-1;
 *   - no attributesV2 patch raises the displayed overall above
 *     max(overall before, potential);
 *   - every OVR > POT at a checkpoint is explained (legacy path, already over
 *     potential when converted, or potential lowered elsewhere);
 *   - offseason progressionDelta is the displayed attributesV2 change only.
 *
 * Soak tier (real-worker simulation, several minutes per seed): runs under
 * `npm run test:soak` through vitest.soak.config.ts, not `test:unit`.
 * Set J1_REPORT=<path> to write the measured outcome as JSON.
 */
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it, vi } from 'vitest';
import { writeFileSync } from 'node:fs';

const T = (globalThis.__J1 = globalThis.__J1 || {});
function resetTrace() {
  T.ctx = 'init';
  T.firstJump = new Map(); // id -> { pos, jump, ovrBefore, pot }
  T.patchViolations = [];
  T.offPatch = new Map(); // id -> { before, after } on the displayed formula, offseason only
  T.devNoV2 = [];
  T.legacyRuns = [];
  T.retirements = [];
}
resetTrace();

vi.mock('../../src/worker/playerDerivedRatings.js', async () => {
  const actual = await vi.importActual('../../src/worker/playerDerivedRatings.js');
  return {
    ...actual,
    derivePlayerVisibleRatingsPatch: (player, attrs = player?.attributesV2) => {
      const out = actual.derivePlayerVisibleRatingsPatch(player, attrs);
      const J = globalThis.__J1;
      const id = String(player?.id);
      const before = actual.calculateOverallFromAttributesV2(player, player?.attributesV2);
      const after = out?.ovr ?? null;
      const shown = Number(player?.ovr);
      if (!J.firstJump.has(id)) J.firstJump.set(id, { pos: player?.pos, jump: before - shown, ovrBefore: shown, pot: player?.potential ?? null });
      const pot = Number(player?.potential);
      if (after != null && Number.isFinite(pot) && after > Math.max(before, pot)) {
        J.patchViolations.push({ ctx: J.ctx, id, pos: player?.pos, before, after, pot });
      }
      if (String(J.ctx).startsWith('off')) J.offPatch.set(id, { before, after });
      return out;
    },
  };
});

vi.mock('../../src/core/progression/evolutionEngine.ts', async () => {
  const actual = await vi.importActual('../../src/core/progression/evolutionEngine.ts');
  return {
    ...actual,
    processWeeklyEvolution: (input) => {
      const byId = new Map(input.players.map((p) => [String(p.id), p]));
      for (const game of input.results ?? []) {
        for (const side of ['home', 'away']) {
          for (const id of Object.keys(game?.boxScore?.[side] ?? {})) {
            const p = byId.get(String(id));
            if (p && p.teamId != null && !p.attributesV2) globalThis.__J1.devNoV2.push({ ctx: globalThis.__J1.ctx, step: 'weekly', id: String(id) });
          }
        }
      }
      return actual.processWeeklyEvolution(input);
    },
  };
});

vi.mock('../../src/core/progression-logic.js', async () => {
  const actual = await vi.importActual('../../src/core/progression-logic.js');
  return {
    ...actual,
    processPlayerProgression: (players, options) => {
      const J = globalThis.__J1;
      let rostered = 0;
      for (const p of players) {
        if (p.status === 'retired' || p.status === 'draft_eligible') continue;
        if (p.teamId != null) { rostered += 1; J.devNoV2.push({ ctx: J.ctx, step: 'offseason_legacy', id: String(p.id) }); }
      }
      J.legacyRuns.push({ ctx: J.ctx, players: players.length, rostered });
      return actual.processPlayerProgression(players, options);
    },
  };
});

vi.mock('../../src/core/retirement-system.js', async () => {
  const actual = await vi.importActual('../../src/core/retirement-system.js');
  return {
    ...actual,
    evaluateRetirements: (players) => {
      const res = actual.evaluateRetirements(players);
      const byId = new Map(players.map((p) => [String(p.id), p]));
      globalThis.__J1.retirements.push({
        ctx: globalThis.__J1.ctx,
        total: res.retirements.length,
        rostered: res.retirements.filter((r) => byId.get(String(r.id))?.teamId != null).length,
        age34plus: res.retirements.filter((r) => Number(r.age) >= 34).length,
      });
      return res;
    },
  };
});

let M = null;
async function loadFreshModules() {
  vi.resetModules();
  delete globalThis.self;
  globalThis.indexedDB = new IDBFactory();
  M = {
    ...(await import('../../src/worker/protocol.js')),
    ...(await import('../../src/testSupport/dynastySoakRunner.js')),
    ...(await import('../../src/db/cache.js')),
    ...(await import('../../src/core/utils.js')),
    ...(await import('../../src/data/default-teams.js')),
  };
  await M.loadWorkerModule();
  await req(M.toWorker.INIT, {});
}

const USER = 0;
const SEEDS = [1684, 20260613];
const LONG = { timeoutMs: 1_800_000 };
const REPORT = process.env.J1_REPORT || null;
const req = (type, payload = {}, opts = {}) => M.dispatchWorker(type, payload, { timeoutMs: 600_000, ...opts });
async function fire(type, payload = {}) {
  globalThis.self.onmessage({ data: { type, payload } });
  return req(M.toWorker.REQUEST_FULL_STATE, {});
}
async function cutUserRosterTo53() {
  const roster = M.cache.getPlayersByTeam(USER).slice().sort((a, b) => (a.ovr - b.ovr) || String(a.id).localeCompare(String(b.id)));
  const extra = roster.length - 53;
  if (extra > 0) await req(M.toWorker.BULK_RELEASE_PLAYERS, { teamId: USER, playerIds: roster.slice(0, extra).map((p) => p.id) });
  if (M.cache.getPlayersByTeam(USER).length < 53) await req(M.toWorker.FILL_ROSTER_TO_MINIMUM, { teamId: USER });
}
const activePlayers = () => M.cache.getAllPlayers().filter((p) => p.status !== 'retired' && p.status !== 'draft_eligible');

function checkpoint(label) {
  const players = activePlayers();
  const ros = players.filter((p) => p.teamId != null);
  const fa = players.filter((p) => p.teamId == null);
  const count = (arr, f) => arr.filter(f).length;
  const overPot = players.filter((p) => Number(p.ovr) > Number(p.potential));
  const unexplained = overPot.filter((p) => {
    if (!p.attributesV2) return false; // legacy path (never-played free agent)
    const first = T.firstJump.get(String(p.id));
    if (!first) return false; // converted, never patched: still shows his pre-conversion overall
    if (Number(first.ovrBefore) > Number(first.pot)) return false; // already over potential when converted
    if (Number(p.potential) < Number(first.pot)) return false; // potential lowered by a non-V2 step
    return true;
  });
  return {
    label,
    phase: M.cache.getMeta().phase,
    rostered: ros.length,
    freeAgents: fa.length,
    rosteredNoV2: count(ros, (p) => !p.attributesV2),
    freeAgentsNoV2: count(fa, (p) => !p.attributesV2),
    ovr99: count(ros, (p) => p.ovr >= 99),
    ovr98: count(ros, (p) => p.ovr === 98),
    ovr95: count(ros, (p) => p.ovr >= 95),
    ovr90: count(ros, (p) => p.ovr >= 90),
    pot99Pct: Math.round((count(ros, (p) => p.potential >= 99) / Math.max(1, ros.length)) * 1000) / 10,
    ovrGtPot: overPot.length,
    ovrGtPotUnexplained: unexplained.map((p) => ({ id: p.id, pos: p.pos, ovr: p.ovr, pot: p.potential })),
  };
}

async function simSeasonToOffseason() {
  for (let k = 0; k < 8; k += 1) {
    const v = await req(M.toWorker.SIM_TO_PHASE, { targetPhase: 'offseason' }, LONG);
    if (['offseason_resign', 'offseason'].includes(v.payload?.phase)) break;
    await cutUserRosterTo53();
  }
}

/** progressionDelta of every offseason-patched V2 player is its displayed V2 change (no conversion jump). */
function progressionDeltaMismatches() {
  const out = [];
  for (const [id, row] of T.offPatch) {
    const p = M.cache.getPlayer(id);
    if (!p || p.status === 'retired') continue;
    if (Number(p.progressionDelta) !== Number(row.after) - Number(row.before)) out.push({ id, progressionDelta: p.progressionDelta, before: row.before, after: row.after });
  }
  return out;
}

async function runSeed(seed) {
  resetTrace();
  await loadFreshModules();
  M.Utils.setSeed(seed);
  await req(M.toWorker.NEW_LEAGUE, {
    teams: M.DEFAULT_TEAMS,
    options: { userTeamId: USER, name: `J1 ${seed}`, year: 2026, salaryCap: 301.2, difficulty: 'Normal', settings: { salaryCap: 301.2 } },
  }, LONG);
  const out = { seed, cps: {} };
  out.cps.CP1 = checkpoint('CP1');

  T.ctx = 'season1';
  await simSeasonToOffseason();
  out.cps.CP2 = checkpoint('CP2');

  T.ctx = 'off1';
  T.offPatch = new Map();
  await req(M.toWorker.ADVANCE_OFFSEASON, {}, LONG);
  expect(M.cache.getMeta().phase).toBe('free_agency');
  out.progressionDeltaMismatches1 = progressionDeltaMismatches();

  T.ctx = 'fa1';
  for (let d = 1; d <= 8 && M.cache.getMeta().phase === 'free_agency'; d += 1) await fire(M.toWorker.ADVANCE_FREE_AGENCY_DAY);
  await req(M.toWorker.FILL_ROSTER_TO_MINIMUM, { teamId: USER });
  for (let w = 0; w < 8 && M.cache.getMeta().phase === 'draft_combine'; w += 1) await fire(M.toWorker.ADVANCE_COMBINE_WEEK);
  T.ctx = 'draft1';
  await req(M.toWorker.START_DRAFT, {});
  for (let guard = 0; guard < 800 && M.cache.getMeta().phase === 'draft'; guard += 1) {
    const ds = M.cache.getMeta().draftState;
    if (!ds || ds.currentPickIndex >= ds.picks.length) break;
    if (Number(ds.picks[ds.currentPickIndex].teamId) === USER) {
      const board = M.cache.getAllPlayers().filter((p) => p.status === 'draft_eligible')
        .sort((a, b) => (b.ovr - a.ovr) || String(a.id).localeCompare(String(b.id)));
      await req(M.toWorker.MAKE_DRAFT_PICK, { playerId: board[0].id });
    } else {
      await req(M.toWorker.SIM_DRAFT_PICK, {});
    }
  }
  expect(M.cache.getMeta().phase).toBe('preseason');
  await cutUserRosterTo53();
  T.ctx = 'week1s2';
  await req(M.toWorker.ADVANCE_WEEK, {}, LONG);
  expect(M.cache.getMeta().phase).toBe('regular');
  out.cps.CP3 = checkpoint('CP3');

  T.ctx = 'season2';
  await simSeasonToOffseason();
  out.cps.CP4 = checkpoint('CP4');

  // Season 2 offseason (retirements + the second offseason progression pass).
  T.ctx = 'off2';
  T.offPatch = new Map();
  await req(M.toWorker.ADVANCE_OFFSEASON, {}, LONG);
  out.progressionDeltaMismatches2 = progressionDeltaMismatches();

  // Per-position mean of the first V2-driven overall move (the conversion jump).
  const byPos = {};
  for (const row of T.firstJump.values()) (byPos[row.pos] ??= []).push(row.jump);
  out.conversionJump = Object.fromEntries(Object.entries(byPos).map(([pos, v]) => [pos, {
    n: v.length,
    mean: Math.round((v.reduce((s, x) => s + x, 0) / v.length) * 100) / 100,
    min: Math.min(...v),
    max: Math.max(...v),
  }]));
  out.patchViolations = T.patchViolations.slice(0, 10);
  out.patchViolationCount = T.patchViolations.length;
  out.devNoV2 = T.devNoV2.slice(0, 10);
  out.devNoV2Count = T.devNoV2.length;
  out.legacyRuns = T.legacyRuns;
  out.retirements = T.retirements;
  return out;
}

describe('PR J1: progression calibration and potential ceiling (worker, two seeds)', () => {
  const reports = [];
  for (const seed of SEEDS) {
    it(`seed ${seed}: CP1-CP4 structural invariants hold through the Season 2 offseason`, async () => {
      const r = await runSeed(seed);

      // Rostered players are converted before any development step runs on them.
      expect(r.devNoV2Count, JSON.stringify(r.devNoV2)).toBe(0);
      for (const run of r.legacyRuns) expect(run.rostered).toBe(0);
      expect(r.cps.CP2.rosteredNoV2).toBe(0);
      expect(r.cps.CP4.rosteredNoV2).toBe(0);

      // Conversion jump: per-position mean within +/-1.
      for (const [pos, row] of Object.entries(r.conversionJump)) {
        if (row.n < 10) continue;
        expect(Math.abs(row.mean), `${pos} ${JSON.stringify(row)}`).toBeLessThanOrEqual(1);
      }

      // Growth never lifts the displayed overall above potential; every OVR > POT is explained.
      expect(r.patchViolationCount, JSON.stringify(r.patchViolations)).toBe(0);
      for (const cp of ['CP1', 'CP2', 'CP3', 'CP4']) {
        expect(r.cps[cp].ovrGtPotUnexplained, cp).toEqual([]);
      }
      expect(r.cps.CP1.ovrGtPot).toBe(0);

      // progressionDelta carries no conversion jump.
      expect(r.progressionDeltaMismatches1).toEqual([]);
      expect(r.progressionDeltaMismatches2).toEqual([]);

      const summary = { seed, cps: r.cps, conversionJump: r.conversionJump, retirements: r.retirements, legacyRuns: r.legacyRuns };
      reports.push(summary);
      console.log('J1 PROGRESSION', JSON.stringify(summary));
      if (REPORT) writeFileSync(REPORT, JSON.stringify(reports, null, 1));
    }, 3_600_000);
  }
});
