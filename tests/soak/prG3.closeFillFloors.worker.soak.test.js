/**
 * PR G3 — floor-first pass at free-agency close, through the real worker
 * protocol: 32-team Season 1 -> FA close -> draft -> rollover -> cut to 53 ->
 * Season 2 Week 1, on seeds 1684 and 20260613, each simulated ONCE.
 *
 * Replay is checked on the close-fill itself, not by simulating the season
 * again: the full cache and RNG state are saved at the exact moment
 * close-fill starts (the floor pass's first 'offseason' cap read), and after
 * Week 1 the final free-agency day is replayed on a fresh copy of that saved
 * state (market stubbed out, state restored at the same entry point). The
 * signings, rosters, cap rooms and meta.lastCloseFillFloorReport must match.
 *
 * Structural invariants only (no hole-count quotas):
 *   - exact close-fill replay from the saved pre-close-fill state;
 *   - the user roster is identical before and after close-fill;
 *   - every AI floor hole left at FA close carries a refusal reason
 *     (empty_pool / cap / roster_90 / offseason_cap);
 *   - no team over 90 players or over an 'offseason' position cap at close;
 *   - no AI team over the cap at close, rollover or Week 1 that was not
 *     already over it at FA open;
 *   - the floor pass never signs a team above POSITION_FLOOR for a group;
 *   - no floor-pass signing is cut at 53 in a way that re-opens that hole.
 *
 * Soak tier: ~6-8 min of real-worker simulation, so it runs under
 * `npm run test:soak` (vitest.soak.config.ts: tests/soak, *.soak.test.js),
 * not the per-PR `test:unit` gate. The mocked close-fill unit tests stay in
 * tests/unit/prG3.closeFillFloors.test.js.
 *
 * Set G3_REPORT=<path> to write the measured outcome as JSON.
 */
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it, vi } from 'vitest';
import { writeFileSync } from 'node:fs';

vi.mock('../../src/core/roster/positionCaps.js', async () => {
  const actual = await vi.importActual('../../src/core/roster/positionCaps.js');
  return { ...actual, getPositionCaps: vi.fn(actual.getPositionCaps) };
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
    AiLogic: (await import('../../src/core/ai-logic.js')).default,
    positionCaps: await import('../../src/core/roster/positionCaps.js'),
    ...(await import('../../src/core/freeAgency/membership.js')),
  };
  await M.loadWorkerModule();
  await req(M.toWorker.INIT, {});
}

const USER = 0;
const SEEDS = [1684, 20260613];
const LONG = { timeoutMs: 1_800_000 };
const REPORT = process.env.G3_REPORT || null;
const REASONS = new Set(['empty_pool', 'cap', 'roster_90', 'offseason_cap']);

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
const r2 = (n) => Math.round(Number(n) * 100) / 100;

function snapshot() {
  const floor = M.positionCaps.POSITION_FLOOR;
  const off = M.positionCaps.getPositionCaps('offseason');
  return M.cache.getAllTeams().slice().sort((a, b) => Number(a.id) - Number(b.id)).map((t) => {
    const roster = M.cache.getPlayersByTeam(t.id);
    const counts = M.positionCaps.countByPositionGroup(roster);
    return {
      id: Number(t.id), abbr: t.abbr, user: Number(t.id) === USER, roster: roster.length,
      room: r2(M.AiLogic.authoritativeCapRoom(t.id)),
      counts: Object.fromEntries(Object.keys(floor).map((g) => [g, counts[g] ?? 0])),
      holes: Object.entries(floor).filter(([g, f]) => (counts[g] ?? 0) < f).map(([g, f]) => ({ group: g, have: counts[g] ?? 0, floor: f })),
      overOffseason: Object.keys(off).filter((g) => (counts[g] ?? 0) > off[g]),
      ids: roster.map((p) => String(p.id)).sort(),
    };
  });
}
const aiHoles = (snap) => snap.filter((t) => !t.user).flatMap((t) => t.holes.map((h) => `${t.abbr}:${h.group}${h.have}<${h.floor}`));
const overCapAi = (snap) => snap.filter((t) => !t.user && t.room < -0.01).map((t) => t.abbr);

/**
 * Call `onEnter` once, at the floor pass's first 'offseason' cap read: the
 * first thing fillAiRostersAtFreeAgencyClose does before any signing.
 */
function hookCloseFillEntry(onEnter) {
  const fn = M.positionCaps.getPositionCaps;
  const impl = fn.getMockImplementation();
  let fired = 0;
  fn.mockImplementation((target) => {
    if (target === 'offseason' && fired === 0) {
      const limit = Error.stackTraceLimit;
      Error.stackTraceLimit = 50;
      const stack = new Error().stack ?? '';
      Error.stackTraceLimit = limit;
      if (stack.includes('fillAiPositionalFloorsAtFreeAgencyClose')) {
        fired += 1;
        onEnter();
      }
    }
    return impl(target);
  });
  return { fired: () => fired, release: () => fn.mockImplementation(impl) };
}

/** What close-fill produced, relative to the pre-close-fill snapshot. */
function closeFillOutcome(pre) {
  const post = snapshot();
  const preIds = new Map(pre.map((t) => [t.id, new Set(t.ids)]));
  const signings = [];
  for (const t of post) {
    for (const pid of t.ids) {
      if (preIds.get(t.id).has(pid)) continue;
      const p = M.cache.getPlayer(pid);
      signings.push({ teamId: t.id, pid, pos: p?.pos, ovr: p?.ovr, contract: { a: p?.contract?.baseAnnual, y: p?.contract?.years, b: p?.contract?.signingBonus } });
    }
  }
  return {
    post,
    signings,
    rosters: post.map((t) => [t.id, t.ids]),
    capRooms: post.map((t) => [t.id, t.room, r2(M.cache.getTeam(t.id)?.capRoom ?? 0)]),
    floorReport: JSON.parse(JSON.stringify(M.cache.getMeta().lastCloseFillFloorReport ?? null)),
  };
}

/** Re-run the final free-agency day on a fresh copy of the saved pre-close-fill state. */
async function replayCloseFill(saved) {
  M.cache.restoreStartNewSeasonState(saved.handlerState);
  M.Utils.setSeed(saved.seed);
  const hook = hookCloseFillEntry(() => {
    // Exactly the saved state and RNG at close-fill entry.
    M.cache.restoreStartNewSeasonState(saved.entryState);
    M.Utils.setSeed(saved.seed);
    M.positionCaps.getPositionCaps.mockClear();
  });
  const market = vi.spyOn(M.AiLogic, 'processFreeAgencyDay').mockResolvedValue({ signed: [], rejected: [] });
  try {
    await fire(M.toWorker.ADVANCE_FREE_AGENCY_DAY);
  } finally {
    market.mockRestore();
    hook.release();
  }
  expect(hook.fired()).toBe(1);
  return {
    ...closeFillOutcome(saved.pre),
    regularCapReads: M.positionCaps.getPositionCaps.mock.calls.filter(([t]) => t === 'regular').length,
  };
}

async function runSeason(seed) {
  await loadFreshModules();
  M.Utils.setSeed(seed);
  await req(M.toWorker.NEW_LEAGUE, {
    teams: M.DEFAULT_TEAMS,
    options: { userTeamId: USER, name: `G3 ${seed}`, year: 2026, salaryCap: 301.2, difficulty: 'Normal', settings: { salaryCap: 301.2 } },
  }, LONG);
  for (let k = 0; k < 8; k += 1) {
    const v = await req(M.toWorker.SIM_TO_PHASE, { targetPhase: 'offseason' }, LONG);
    if (['offseason_resign', 'offseason'].includes(v.payload?.phase)) break;
    await cutUserRosterTo53();
  }
  await req(M.toWorker.ADVANCE_OFFSEASON, {}, LONG);
  expect(M.cache.getMeta().phase).toBe('free_agency');

  const out = { seed, faOpen: snapshot() };
  // Save the full cache + RNG state at close-fill entry (two independent deep
  // copies: one to reach the handler, one restored at the same entry point).
  let saved = null;
  const hook = hookCloseFillEntry(() => {
    saved = {
      pre: snapshot(),
      prePoolIds: new Set(M.cache.getAllPlayers().filter(M.isSignableFreeAgent).map((p) => String(p.id))),
      handlerState: M.cache.snapshotStartNewSeasonState(),
      entryState: M.cache.snapshotStartNewSeasonState(),
      seed: M.Utils.getSeed(),
    };
    M.positionCaps.getPositionCaps.mockClear();
  });
  for (let d = 1; d <= 8 && M.cache.getMeta().phase === 'free_agency'; d += 1) await fire(M.toWorker.ADVANCE_FREE_AGENCY_DAY);
  hook.release();
  expect(hook.fired()).toBe(1);
  expect(M.cache.getMeta().phase).not.toBe('free_agency');
  out.regularCapReadsAtClose = M.positionCaps.getPositionCaps.mock.calls.filter(([t]) => t === 'regular').length;
  out.saved = saved;
  out.preClose = saved.pre;
  const closeFill = closeFillOutcome(saved.pre);
  out.faClose = closeFill.post;
  out.closeFillResult = closeFill;
  out.floorReport = closeFill.floorReport;

  // Every close-fill signing, classified per team/group: the first
  // (floor - preCount) bodies of a group fill its floor; the rest are surplus.
  const preById = new Map(saved.pre.map((t) => [t.id, t]));
  const closeById = new Map(out.faClose.map((t) => [t.id, t]));
  const tally = {};
  let floorSignings = 0;
  for (const row of closeFill.signings) {
    const group = M.positionCaps.normalizePositionGroup(row.pos);
    const k = `${row.teamId}|${group}`;
    tally[k] = (tally[k] ?? 0) + 1;
    const pre = preById.get(row.teamId).counts[group] ?? 0;
    if (pre + tally[k] <= M.positionCaps.POSITION_FLOOR[group]) floorSignings += 1;
  }
  out.closeFill = { signings: closeFill.signings.length, floor: floorSignings, surplus: closeFill.signings.length - floorSignings, floorPass: out.floorReport?.signed?.length ?? 0, fromPool: closeFill.signings.filter((row) => saved.prePoolIds.has(row.pid)).length };

  await req(M.toWorker.FILL_ROSTER_TO_MINIMUM, { teamId: USER });
  for (let w = 0; w < 8 && M.cache.getMeta().phase === 'draft_combine'; w += 1) await fire(M.toWorker.ADVANCE_COMBINE_WEEK);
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
  out.rollover = snapshot();
  await cutUserRosterTo53();
  await req(M.toWorker.ADVANCE_WEEK, {}, LONG);
  expect(M.cache.getMeta().phase).toBe('regular');
  out.week1 = snapshot();

  // Floor-pass signings that the cut (or anything after close) removed.
  const w1ById = new Map(out.week1.map((t) => [t.id, t]));
  out.floorPassGone = (out.floorReport?.signed ?? []).filter((s) => !w1ById.get(Number(s.teamId)).ids.includes(String(s.playerId)))
    .map((s) => {
      const t = w1ById.get(Number(s.teamId));
      return { team: t.abbr, group: s.group, playerId: String(s.playerId), week1Count: t.counts[s.group], floor: M.positionCaps.POSITION_FLOOR[s.group], reopened: t.counts[s.group] < M.positionCaps.POSITION_FLOOR[s.group] };
    });

  out.summary = {
    preCloseHoles: aiHoles(out.preClose),
    faCloseHoles: aiHoles(out.faClose),
    unfilledReasons: (out.floorReport?.unfilled ?? []).map((r) => `${r.abbr}:${r.group}${r.have}<${r.floor}(${r.reason})`),
    week1Holes: aiHoles(out.week1),
    closeFill: out.closeFill,
    maxAi: Object.fromEntries(['faClose', 'week1'].map((st) => [st, Object.fromEntries(['QB', 'K', 'P'].map((g) => [g, Math.max(...out[st].filter((t) => !t.user).map((t) => t.counts[g]))]))])),
    overCapAi: { faOpen: overCapAi(out.faOpen), faClose: overCapAi(out.faClose), rollover: overCapAi(out.rollover), week1: overCapAi(out.week1) },
    over90AtClose: out.faClose.filter((t) => t.roster > 90).map((t) => t.abbr),
    overOffseasonAtClose: out.faClose.filter((t) => t.overOffseason.length).map((t) => `${t.abbr}:${t.overOffseason.join('/')}`),
    userTouchedAtClose: JSON.stringify(preById.get(USER).ids) !== JSON.stringify(closeById.get(USER).ids),
    floorPassGone: out.floorPassGone,
    regularCapReadsAtClose: out.regularCapReadsAtClose,
  };
  // After Week 1 is recorded: replay close-fill from the saved state.
  out.replay = await replayCloseFill(saved);
  return out;
}

describe('PR G3: floor-first pass at free-agency close (worker, two seeds)', () => {
  const reports = [];
  for (const seed of SEEDS) {
    it(`seed ${seed}: invariants hold through Season 2 Week 1 and close-fill replays exactly`, async () => {
      const a = await runSeason(seed);
      // Exact replay of close-fill from the saved pre-close-fill state.
      expect(a.closeFillResult.signings.length).toBeGreaterThan(0);
      expect(a.replay.signings).toEqual(a.closeFillResult.signings);
      expect(a.replay.rosters).toEqual(a.closeFillResult.rosters);
      expect(a.replay.capRooms).toEqual(a.closeFillResult.capRooms);
      expect(a.replay.floorReport).toEqual(a.floorReport);
      expect(a.replay.regularCapReads).toBe(0);

      const s = a.summary;
      expect(a.faClose).toHaveLength(32);
      // User roster untouched by close-fill (interactive league: count fill skips it too).
      expect(s.userTouchedAtClose).toBe(false);
      expect(a.floorReport.signed.some((row) => Number(row.teamId) === USER)).toBe(false);
      expect(a.floorReport.unfilled.some((row) => Number(row.teamId) === USER)).toBe(false);
      // Every AI hole left at close has a refusal reason from the floor pass.
      const reasons = new Map(a.floorReport.unfilled.map((r) => [`${r.teamId}|${r.group}`, r.reason]));
      for (const t of a.faClose.filter((row) => !row.user)) {
        for (const hole of t.holes) {
          const reason = reasons.get(`${t.id}|${hole.group}`);
          expect(REASONS.has(reason), `${t.abbr}:${hole.group}${hole.have} has no reason`).toBe(true);
        }
      }
      for (const r of a.floorReport.unfilled) expect(REASONS.has(r.reason)).toBe(true);
      expect(s.over90AtClose).toEqual([]);
      expect(s.overOffseasonAtClose).toEqual([]);
      expect(s.regularCapReadsAtClose).toBe(0);
      const openConflicts = new Set(s.overCapAi.faOpen);
      for (const stage of ['faClose', 'rollover', 'week1']) {
        for (const abbr of s.overCapAi[stage]) expect(openConflicts.has(abbr), `${abbr} newly over the cap at ${stage}`).toBe(true);
      }
      // Floor pass: never above POSITION_FLOOR for a group.
      const preById = new Map(a.preClose.map((t) => [t.id, t]));
      const byTeamGroup = {};
      for (const row of a.floorReport.signed) {
        const k = `${row.teamId}|${row.group}`;
        byTeamGroup[k] = (byTeamGroup[k] ?? 0) + 1;
        const pre = preById.get(Number(row.teamId)).counts[row.group];
        expect(pre + byTeamGroup[k], `${k} signed above its floor`).toBeLessThanOrEqual(M.positionCaps.POSITION_FLOOR[row.group]);
      }
      // A floor-pass signing cut at 53 must not re-open that hole.
      expect(s.floorPassGone.filter((row) => row.reopened)).toEqual([]);

      reports.push({ seed, ...s });
      console.log('G3 FLOORS', JSON.stringify(reports.at(-1)));
      if (REPORT) writeFileSync(REPORT, JSON.stringify(reports, null, 1));
    }, 1_800_000);
  }
});
