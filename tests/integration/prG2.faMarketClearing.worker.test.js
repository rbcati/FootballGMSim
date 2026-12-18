/**
 * PR G2 — deterministic 32-team Season 1 → free-agency-close run through the
 * real worker message protocol, on seeds 1684 and 20260613, each run twice.
 *
 * Structural invariants only (no signing-count quotas):
 *   - exact same-seed replay (identical signing list and day summaries);
 *   - no team over 90 players during FA;
 *   - no Day 1–5 market signing takes a team past an 'offseason' position cap,
 *     and getPositionCaps('regular') is never called during FA;
 *   - zero accept-then-reject loops (a rejected offer is gone from the player
 *     after the day, and no team/player/contract rejection repeats);
 *   - every AI bid meets its day's floor of the shared AI market ask;
 *   - any team over the cap is in the conflict list recorded at FA open (the
 *     market never takes a team over; nothing is cut to fix one).
 *
 * Set G2_REPORT=<path> to also write the measured market outcome as JSON.
 */
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it, vi } from 'vitest';
import { writeFileSync } from 'node:fs';

vi.mock('../../src/core/roster/positionCaps.js', async () => {
  const actual = await vi.importActual('../../src/core/roster/positionCaps.js');
  return { ...actual, getPositionCaps: vi.fn(actual.getPositionCaps) };
});

// A second league in the same process does not replay a seed exactly even on
// 0c37aef: data left in IndexedDB by the previous league (and module-level
// state) shifts the Season 1 sim. Every run therefore gets an empty IndexedDB
// and a fresh module graph, as a new save in a fresh worker would.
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
    ...(await import('../../src/core/freeAgency/faMarketPricing.js')),
    ...(await import('../../src/core/freeAgency/aiFaEngine.js')),
  };
  await M.loadWorkerModule();
  await req(M.toWorker.INIT, {});
}

const USER = 0;
const SEEDS = [1684, 20260613];
const LONG = { timeoutMs: 1_800_000 };
const REPORT = process.env.G2_REPORT || null;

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
const r1 = (n) => Math.round(Number(n) * 10) / 10;
const groupCounts = (roster) => M.positionCaps.countByPositionGroup(roster);
const offseasonCaps = () => M.positionCaps.getPositionCaps('offseason');
const overCapGroups = (roster) => Object.entries(groupCounts(roster))
  .filter(([g, n]) => offseasonCaps()[g] != null && n > offseasonCaps()[g]).map(([g]) => g);

/** The worker's bid posture for a team (mirrors injectAIFaBids). */
function bidPosture(team) {
  const wins = Number(team.wins ?? 0); const losses = Number(team.losses ?? 0); const ties = Number(team.ties ?? 0);
  const total = wins + losses + ties;
  if (total < 4) return 'middle';
  const wp = (wins + ties * 0.5) / total;
  if (wp >= 0.60) return 'contender';
  if (wp >= 0.45) return 'playoff_hunt';
  if (wp >= 0.38) return 'middle';
  return 'rebuild';
}

/**
 * AI teams whose bid on the cheapest 80+ FA today passes the bid gate: the
 * bid built from today's ask at the team's posture (buildAIBidFromAsk) has a
 * cap hit within the team's spendable cap. No cap-percentage ceiling.
 */
function teamsAbleToBidOn80Plus(day) {
  const pool = M.cache.getAllPlayers().filter(M.isSignableFreeAgent);
  const elite = pool.filter((p) => Number(p.ovr) >= 80);
  if (!elite.length) return 0;
  const asks = elite.map((p) => M.buildFaDecisionAsk(p, { pool, day }).ask);
  return M.cache.getAllTeams().filter((t) => Number(t.id) !== USER).filter((t) => {
    const spendable = M.AiLogic.aiFaSpendableCap(t.id);
    const posture = bidPosture(t);
    return asks.some((ask) => {
      const bid = M.buildAIBidFromAsk(t, null, ask, { posture, spendableCap: spendable, floorRatio: M.faWeakFloorRatio(day) });
      return !bid.skipped;
    });
  }).length;
}

async function runSeasonToFaClose(seed) {
  await loadFreshModules();
  M.Utils.setSeed(seed);
  await req(M.toWorker.NEW_LEAGUE, {
    teams: M.DEFAULT_TEAMS,
    options: { userTeamId: USER, name: `G2 ${seed}`, year: 2026, salaryCap: 301.2, difficulty: 'Normal', settings: { salaryCap: 301.2 } },
  }, LONG);
  for (let k = 0; k < 8; k += 1) {
    const v = await req(M.toWorker.SIM_TO_PHASE, { targetPhase: 'offseason' }, LONG);
    if (['offseason_resign', 'offseason'].includes(v.payload?.phase)) break;
    await cutUserRosterTo53();
  }
  await req(M.toWorker.ADVANCE_OFFSEASON, {}, LONG);
  expect(M.cache.getMeta().phase).toBe('free_agency');

  const out = {
    seed, teamCount: M.cache.getAllTeams().length, days: [], signings: [], rejected: [], bidFloorViolations: [],
    rosterOver90: [], marketCapBreaches: [], loops: [], persistedRejectionLeaks: [],
  };
  const teamsAtOpen = M.cache.getAllTeams().map((t) => ({ id: t.id, abbr: t.abbr, capRoom: Number(t.capRoom ?? 0), roster: M.cache.getPlayersByTeam(t.id).length, overCapGroups: overCapGroups(M.cache.getPlayersByTeam(t.id)) }));
  out.conflictsAtOpen = teamsAtOpen.filter((t) => t.capRoom < 0).map((t) => ({ abbr: t.abbr, roster: t.roster, capRoom: r1(t.capRoom) }));
  const overGroupsAtOpen = new Map(teamsAtOpen.map((t) => [Number(t.id), new Set(t.overCapGroups)]));
  const pool0 = M.cache.getAllPlayers().filter(M.isSignableFreeAgent).sort((a, b) => (b.ovr - a.ovr) || String(a.id).localeCompare(String(b.id)));
  out.poolAtOpen = { size: pool0.length, ovr80: pool0.filter((p) => p.ovr >= 80).length };
  const top20 = new Set(pool0.slice(0, 20).map((p) => String(p.id)));
  const ovr80 = new Set(pool0.filter((p) => p.ovr >= 80).map((p) => String(p.id)));
  out.ableToBid80 = {};

  const original = M.AiLogic.processFreeAgencyDay.bind(M.AiLogic);
  const origEval = M.AiLogic.evaluateOffers.bind(M.AiLogic);
  let weakPlayerDays = 0;
  const evalSpy = vi.spyOn(M.AiLogic, 'evaluateOffers').mockImplementation((player, day) => {
    const res = origEval(player, day);
    if (res?.heldOutWeak) weakPlayerDays += 1;
    return res;
  });
  const spy = vi.spyOn(M.AiLogic, 'processFreeAgencyDay').mockImplementation(async (day) => {
    out.ableToBid80[day] = teamsAbleToBidOn80Plus(day);
    const pool = M.cache.getAllPlayers().filter(M.isSignableFreeAgent);
    for (const p of pool) {
      const aiOffers = (p.offers ?? []).filter((o) => Number(o.teamId) !== USER);
      if (!aiOffers.length) continue;
      const { askTotal } = M.buildFaDecisionAsk(p, { pool: pool.filter((x) => x.pos === p.pos), day });
      for (const o of aiOffers) {
        if (M.faContractTotal(o.contract) + 1e-6 < askTotal * M.faWeakFloorRatio(day)) {
          out.bidFloorViolations.push({ day, playerId: p.id, teamId: o.teamId, total: r1(M.faContractTotal(o.contract)), floor: r1(askTotal * M.faWeakFloorRatio(day)) });
        }
      }
    }
    const summary = await original(day);
    for (const s of summary.signed) {
      const p = M.cache.getPlayer(s.playerId);
      out.signings.push({ day, playerId: String(s.playerId), teamId: Number(s.teamId), ovr: p?.ovr, pos: p?.pos, contract: { a: p?.contract?.baseAnnual, y: p?.contract?.yearsTotal, b: p?.contract?.signingBonus } });
      const roster = M.cache.getPlayersByTeam(s.teamId);
      const newOver = overCapGroups(roster).filter((g) => !overGroupsAtOpen.get(Number(s.teamId))?.has(g));
      if (newOver.length) out.marketCapBreaches.push({ day, teamId: s.teamId, groups: newOver });
    }
    for (const r of summary.rejected) {
      const p = M.cache.getPlayer(r.playerId);
      if ((p?.offers ?? []).some((o) => Number(o.teamId) === Number(r.teamId))) out.persistedRejectionLeaks.push({ day, ...r });
      out.rejected.push({ day, playerId: String(r.playerId), teamId: Number(r.teamId), reason: r.reason });
    }
    return summary;
  });

  M.positionCaps.getPositionCaps.mockClear();
  for (let d = 1; d <= 6 && M.cache.getMeta().phase === 'free_agency'; d += 1) {
    const day = M.cache.getMeta().freeAgencyState?.day;
    await fire(M.toWorker.ADVANCE_FREE_AGENCY_DAY);
    const marketSignings = out.signings.filter((s) => s.day === day).length;
    out.days.push({ day, marketSignings, phaseAfter: M.cache.getMeta().phase });
    for (const t of M.cache.getAllTeams()) {
      const n = M.cache.getPlayersByTeam(t.id).length;
      if (n > 90) out.rosterOver90.push({ day, abbr: t.abbr, roster: n });
    }
  }
  out.regularCapReadsDuringFa = M.positionCaps.getPositionCaps.mock.calls.filter(([t]) => t === 'regular').length;
  spy.mockRestore();
  evalSpy.mockRestore();

  // Loops: the same team rejected for the same player with the same contract on two days.
  const seen = new Map();
  for (const r of out.rejected) {
    const k = `${r.playerId}|${r.teamId}`;
    if (seen.has(k) && seen.get(k) !== r.day) out.loops.push(r);
    seen.set(k, r.day);
  }

  const finalById = new Map(M.cache.getAllPlayers().map((p) => [String(p.id), p]));
  const signedIds = new Set(out.signings.map((s) => s.playerId));
  const teamsAtClose = M.cache.getAllTeams().map((t) => {
    const roster = M.cache.getPlayersByTeam(t.id);
    const g = groupCounts(roster);
    return { id: t.id, abbr: t.abbr, roster: roster.length, capRoom: r1(t.capRoom ?? 0), QB: g.QB ?? 0, K: g.K ?? 0, P: g.P ?? 0, groups: g };
  });
  out.metrics = {
    market5d: out.signings.length,
    perDay: out.days.map((d) => d.marketSignings),
    top20Signed: [...top20].filter((id) => signedIds.has(id)).length,
    ovr80UnsignedAtClose: [...ovr80].filter((id) => M.isSignableFreeAgent(finalById.get(id))).length,
    maxPos: { QB: Math.max(...teamsAtClose.map((t) => t.QB)), K: Math.max(...teamsAtClose.map((t) => t.K)), P: Math.max(...teamsAtClose.map((t) => t.P)) },
    over90: out.rosterOver90.length,
    overCapClose: teamsAtClose.filter((t) => t.capRoom < 0).map((t) => ({ abbr: t.abbr, roster: t.roster, capRoom: t.capRoom })),
    acceptThenReject: out.rejected.length,
    rejectReasons: out.rejected.reduce((m, r) => ({ ...m, [r.reason]: (m[r.reason] ?? 0) + 1 }), {}),
    weakPlayerDays,
    ableToBid80: out.ableToBid80,
    f8FloorHoles: teamsAtClose.filter((t) => t.id !== USER).flatMap((t) => Object.entries(M.positionCaps.POSITION_FLOOR)
      .filter(([g, f]) => (t.groups[g] ?? 0) < f).map(([g, f]) => `${t.abbr}:${g}${t.groups[g] ?? 0}<${f}`)),
  };
  out.closeFillSignings = M.cache.getAllPlayers().filter((p) => pool0.some((x) => String(x.id) === String(p.id)) && !M.isSignableFreeAgent(p) && !signedIds.has(String(p.id))).length;
  return out;
}

describe('PR G2: deterministic 32-team AI free-agency market', () => {
  const reports = [];
  for (const seed of SEEDS) {
    it(`seed ${seed}: invariants hold and the run replays exactly`, async () => {
      const a = await runSeasonToFaClose(seed);
      const b = await runSeasonToFaClose(seed);

      expect(a.teamCount).toBe(32);
      // Exact same-seed replay.
      expect(b.signings).toEqual(a.signings);
      expect(b.rejected).toEqual(a.rejected);
      expect(b.metrics).toEqual(a.metrics);

      expect(a.rosterOver90).toEqual([]);
      expect(a.marketCapBreaches).toEqual([]);
      expect(a.regularCapReadsDuringFa).toBe(0);
      expect(a.loops).toEqual([]);
      expect(a.persistedRejectionLeaks).toEqual([]);
      expect(a.bidFloorViolations).toEqual([]);
      // Over-cap teams: recorded at FA open; the market adds none.
      const conflicts = new Set(a.conflictsAtOpen.map((t) => t.abbr));
      for (const t of a.metrics.overCapClose) expect(conflicts.has(t.abbr), `${t.abbr} went over the cap during FA`).toBe(true);

      reports.push({ seed, poolAtOpen: a.poolAtOpen, conflictsAtOpen: a.conflictsAtOpen, closeFillSignings: a.closeFillSignings, ...a.metrics });
      console.log('G2 MARKET', JSON.stringify(reports.at(-1)));
      if (REPORT) writeFileSync(REPORT, JSON.stringify(reports, null, 1));
    }, 2_400_000);
  }
});
