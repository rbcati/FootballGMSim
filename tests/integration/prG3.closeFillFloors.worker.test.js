/**
 * PR G3 — floor-first pass at free-agency close, through the real worker
 * protocol: 32-team Season 1 -> FA close -> draft -> rollover -> cut to 53 ->
 * Season 2 Week 1, on seeds 1684 and 20260613, each run twice.
 *
 * Structural invariants only (no hole-count quotas):
 *   - exact same-seed replay;
 *   - the user roster is identical before and after close-fill;
 *   - every AI floor hole left at FA close carries a refusal reason
 *     (empty_pool / cap / roster_90 / offseason_cap);
 *   - no team over 90 players or over an 'offseason' position cap at close;
 *   - no AI team over the cap at close, rollover or Week 1 that was not
 *     already over it at FA open;
 *   - the floor pass never signs a team above POSITION_FLOOR for a group;
 *   - no floor-pass signing is cut at 53 in a way that re-opens that hole.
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
  const maxDays = M.cache.getMeta().freeAgencyState?.maxDays;
  const original = M.AiLogic.processFreeAgencyDay.bind(M.AiLogic);
  let preClose = null; let prePoolIds = null;
  const spy = vi.spyOn(M.AiLogic, 'processFreeAgencyDay').mockImplementation(async (day) => {
    const summary = await original(day);
    if (day === maxDays) {
      // Market done; close-fill runs next in the same handler.
      preClose = snapshot();
      prePoolIds = new Set(M.cache.getAllPlayers().filter(M.isSignableFreeAgent).map((p) => String(p.id)));
      M.positionCaps.getPositionCaps.mockClear();
    }
    return summary;
  });
  for (let d = 1; d <= 8 && M.cache.getMeta().phase === 'free_agency'; d += 1) await fire(M.toWorker.ADVANCE_FREE_AGENCY_DAY);
  spy.mockRestore();
  expect(M.cache.getMeta().phase).not.toBe('free_agency');
  out.regularCapReadsAtClose = M.positionCaps.getPositionCaps.mock.calls.filter(([t]) => t === 'regular').length;
  out.preClose = preClose;
  out.faClose = snapshot();
  out.floorReport = JSON.parse(JSON.stringify(M.cache.getMeta().lastCloseFillFloorReport ?? null));

  // Every close-fill signing, classified per team/group: the first
  // (floor - preCount) bodies of a group fill its floor; the rest are surplus.
  const preById = new Map(preClose.map((t) => [t.id, t]));
  const closeById = new Map(out.faClose.map((t) => [t.id, t]));
  const signedAtClose = [];
  for (const t of out.faClose) {
    const before = new Set(preById.get(t.id).ids);
    for (const pid of t.ids) if (!before.has(pid)) signedAtClose.push({ teamId: t.id, pid, group: M.positionCaps.normalizePositionGroup(M.cache.getPlayer(pid)?.pos), fromPool: prePoolIds.has(pid) });
  }
  const tally = {};
  let floorSignings = 0;
  for (const s of signedAtClose) {
    const k = `${s.teamId}|${s.group}`;
    tally[k] = (tally[k] ?? 0) + 1;
    const pre = preById.get(s.teamId).counts[s.group] ?? 0;
    if (pre + tally[k] <= M.positionCaps.POSITION_FLOOR[s.group]) floorSignings += 1;
  }
  out.closeFill = { signings: signedAtClose.length, floor: floorSignings, surplus: signedAtClose.length - floorSignings, floorPass: out.floorReport?.signed?.length ?? 0 };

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
    preCloseHoles: aiHoles(preClose),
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
  return out;
}

describe('PR G3: floor-first pass at free-agency close (worker, two seeds)', () => {
  const reports = [];
  for (const seed of SEEDS) {
    it(`seed ${seed}: invariants hold through Season 2 Week 1 and the run replays exactly`, async () => {
      const a = await runSeason(seed);
      const b = await runSeason(seed);
      expect(b.summary).toEqual(a.summary);
      expect(b.floorReport).toEqual(a.floorReport);
      expect(b.week1.map((t) => t.ids)).toEqual(a.week1.map((t) => t.ids));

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
    }, 3_600_000);
  }
});
