/**
 * PR J2d: AI depth re-signings at contract expiry never cost more than the
 * player's Day-1 free-agency ask, through the real worker protocol: 32 teams,
 * two full seasons and offseasons to Season 3 Week 1, on seeds 1684 and
 * 20260613.
 *
 *   - every retainAiDepthAtExpiry deal: Year-1 hit at or below the ask, which is
 *     recomputed here from a copy of the league taken when the expiry plan is
 *     made (before any deal is written);
 *   - no team over the hard cap by more than $1 at any checkpoint, no stalls;
 *   - no AI roster under 46 at free-agency close, no roster under 53 at Week 1,
 *     none over an offseason position cap at close, never a third K or P.
 *
 * Unsigned stars are logged next to the numbers from before this PR (292caa1b at
 * the same checkpoints), never asserted.
 *
 * Soak tier (several minutes per seed): runs under `npm run test:soak`.
 * Set J2D_REPORT=<path> to write the measured outcome as JSON.
 */
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it, vi } from 'vitest';
import { writeFileSync } from 'node:fs';

/** The market as it stood when the worker planned its contract expirations. */
const expiry = vi.hoisted(() => ({ last: null }));
vi.mock('../../src/core/contracts/contractExpiry.js', async (importOriginal) => {
  const actual = await importOriginal();
  const { isSignableFreeAgent } = await import('../../src/core/freeAgency/membership.js');
  return {
    ...actual,
    planContractExpiry: (players) => {
      const plan = actual.planContractExpiry(players);
      const leaving = new Set(plan.releases.map((r) => String(r.playerId)));
      expiry.last = {
        leaving,
        pool: structuredClone(players.filter((p) => leaving.has(String(p.id)) || isSignableFreeAgent(p))),
      };
      return plan;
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
    ...(await import('../../src/db/index.js')),
    ...(await import('../../src/core/utils.js')),
    ...(await import('../../src/core/trade-logic.js')),
    ...(await import('../../src/data/default-teams.js')),
    ...(await import('../../src/core/freeAgency/membership.js')),
    ...(await import('../../src/core/freeAgency/faMarketPricing.js')),
    ...(await import('../../src/core/roster/positionCaps.js')),
    AiLogic: (await import('../../src/core/ai-logic.js')).default,
  };
  await M.loadWorkerModule();
  await req(M.toWorker.INIT, {});
}

const USER = 0;
const SEEDS = [1684, 20260613];
const LONG = { timeoutMs: 1_800_000 };
const REPORT = process.env.J2D_REPORT || null;
const ONE_DOLLAR = 1e-6; // cap figures are in $M
const FA_CLOSE_MIN = 46;
const WEEK1_MIN = 53;
const SPECIALISTS = ['K', 'P'];

/** The same numbers on 292caa1b, before the ask cap. Logged for comparison only. */
const BEFORE = {
  1684: [
    {
      offseason: 'S1->S2',
      depth: { count: 143, spend: 2272.45, over90: 25, meanOver90: 42.26 },
      open: { over85: 25, over90: 12, specialists85: 0, medianAiRoster: 43, aiSpendable: 389.73, aiRoom: { median: 17.43, max: 52.06 } },
      close: { over85: 21, over90: 8, specialists85: 0, aiSpendable: 16.72, aiRoom: { median: 2.25, max: 7.56 } },
    },
    {
      offseason: 'S2->S3',
      depth: { count: 147, spend: 2330.57, over90: 34, meanOver90: 40.46 },
      open: { over85: 54, over90: 24, specialists85: 1, medianAiRoster: 40, aiSpendable: 232.84, aiRoom: { median: 17.2, max: 29.29 } },
      close: { over85: 52, over90: 23, specialists85: 0, aiSpendable: 31.82, aiRoom: { median: 4.77, max: 13.82 } },
    },
  ],
  20260613: [
    {
      offseason: 'S1->S2',
      depth: { count: 137, spend: 2230.83, over90: 20, meanOver90: 44.6 },
      open: { over85: 31, over90: 6, specialists85: 1, medianAiRoster: 43, aiSpendable: 455.84, aiRoom: { median: 19.59, max: 64.53 } },
      close: { over85: 23, over90: 1, specialists85: 0, aiSpendable: 26.27, aiRoom: { median: 2.94, max: 15.56 } },
    },
    {
      offseason: 'S2->S3',
      depth: { count: 180, spend: 2330.81, over90: 22, meanOver90: 41.63 },
      open: { over85: 48, over90: 15, specialists85: 3, medianAiRoster: 41, aiSpendable: 240.33, aiRoom: { median: 17.52, max: 27.56 } },
      close: { over85: 44, over90: 14, specialists85: 0, aiSpendable: 45.53, aiRoom: { median: 5.52, max: 13.75 } },
    },
  ],
};

const cents = (n) => Math.round(n * 100) / 100;
const sum = (a) => a.reduce((s, v) => s + v, 0);
const mean = (a) => (a.length ? sum(a) / a.length : 0);
const median = (a) => {
  const s = [...a].sort((x, y) => x - y);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
};
const year1Hit = (deal) => deal.baseAnnual + deal.signingBonus / deal.years;
const req = (type, payload = {}, opts = {}) => M.dispatchWorker(type, payload, { timeoutMs: 600_000, ...opts });
async function fire(type, payload = {}) {
  globalThis.self.onmessage({ data: { type, payload } });
  return req(M.toWorker.REQUEST_FULL_STATE, {});
}
const phase = () => M.cache.getMeta().phase;
const freeAgents = () => M.cache.getAllPlayers().filter((p) => M.isSignableFreeAgent(p));
const aiTeams = () => M.cache.getAllTeams().filter((t) => Number(t.id) !== USER);
const rosterOf = (team) => M.cache.getPlayersByTeam(team.id);
const aiRoom = () => {
  const rooms = aiTeams().map((t) => M.AiLogic.authoritativeCapRoom(t.id));
  return { median: cents(median(rooms)), max: cents(Math.max(...rooms)) };
};
const stars = (list) => {
  const over85 = list.filter((p) => p.ovr >= 85);
  return { over85: over85.length, over90: list.filter((p) => p.ovr >= 90).length, specialists85: over85.filter((p) => SPECIALISTS.includes(p.pos)).length };
};

async function cutUserRosterTo53() {
  const roster = M.cache.getPlayersByTeam(USER).slice().sort((a, b) => (a.ovr - b.ovr) || String(a.id).localeCompare(String(b.id)));
  const extra = roster.length - 53;
  if (extra > 0) await req(M.toWorker.BULK_RELEASE_PLAYERS, { teamId: USER, playerIds: roster.slice(0, extra).map((p) => p.id) });
  if (M.cache.getPlayersByTeam(USER).length < 53) await req(M.toWorker.FILL_ROSTER_TO_MINIMUM, { teamId: USER });
}

function makeRun(seed) {
  const out = { seed, market: [], checkpoints: 0, aboveAsk: [], overCap: [], stalls: [], shortRosters: [], overPositionCap: [], thirdSpecialist: [] };

  const checkpoint = (label) => {
    out.checkpoints += 1;
    const cap = M.resolveAiTradeHardCap(M.cache.getMeta());
    for (const team of M.cache.getAllTeams()) {
      const roster = rosterOf(team);
      const over = M.computeLegalityCapUsed(team, roster) - cap;
      if (over > ONE_DOLLAR) out.overCap.push({ label, teamId: team.id, overDollars: Math.round(over * 1e6) });
      if (Number(team.id) === USER) continue; // the scripted user drafts by rating alone
      const counts = M.countByPositionGroup(roster);
      for (const pos of SPECIALISTS) if ((counts[pos] ?? 0) > 2) out.thirdSpecialist.push({ label, teamId: team.id, pos, count: counts[pos] });
    }
  };
  const checkRosters = (label, teams, minimum) => {
    for (const team of teams) if (rosterOf(team).length < minimum) out.shortRosters.push({ label, teamId: team.id, players: rosterOf(team).length });
  };

  const playSeason = async (season) => {
    for (let guard = 0; guard < 60 && phase() === 'regular'; guard += 1) {
      const week = M.cache.getMeta().currentWeek;
      await req(M.toWorker.ADVANCE_WEEK, { skipUserGame: true }, LONG);
      checkpoint(`S${season} after week ${week}`);
      if (phase() !== 'regular' || M.cache.getMeta().currentWeek !== week) continue;
      // The user roster can fall short of 53 mid-season; fix it and try once more.
      await cutUserRosterTo53();
      await req(M.toWorker.ADVANCE_WEEK, { skipUserGame: true }, LONG);
      if (phase() === 'regular' && M.cache.getMeta().currentWeek === week) {
        out.stalls.push(`S${season} week ${week}`);
        break;
      }
    }
    for (let k = 0; k < 8 && phase() !== 'offseason_resign'; k += 1) {
      await req(M.toWorker.SIM_TO_PHASE, { targetPhase: 'offseason' }, LONG);
      if (phase() !== 'offseason_resign') await cutUserRosterTo53();
    }
    if (phase() !== 'offseason_resign') out.stalls.push(`S${season} never reached the offseason (${phase()})`);
  };

  /** Every depth re-signing of the window against the ask made before it was written. */
  const recordDepthResigns = async (season, seasonId) => {
    const { pool, leaving } = expiry.last;
    const before = new Map(pool.map((p) => [String(p.id), p]));
    const deals = (await M.Transactions.bySeason(seasonId))
      .filter((t) => t.details?.source === 'ai_depth_resign')
      .map((t) => {
        const player = before.get(String(t.details.playerId));
        expect(leaving.has(String(player?.id))).toBe(true);
        return { player, teamId: t.teamId, hit: year1Hit(t.details.contract), askHit: year1Hit(M.buildFaDecisionAsk(player, { pool, day: 1 }).ask) };
      });
    for (const d of deals) {
      if (d.hit > d.askHit) out.aboveAsk.push({ season, playerId: d.player.id, pos: d.player.pos, ovr: d.player.ovr, hit: cents(d.hit), askHit: cents(d.askHit) });
    }
    const elite = deals.filter((d) => d.player.ovr >= 90);
    return { count: deals.length, spend: cents(sum(deals.map((d) => d.hit))), over90: elite.length, meanOver90: cents(mean(elite.map((d) => d.hit))) };
  };

  const offseason = async (season) => {
    const seasonId = M.cache.getMeta().currentSeasonId;
    expiry.last = null;
    await req(M.toWorker.ADVANCE_OFFSEASON, {}, LONG);
    if (phase() !== 'free_agency') out.stalls.push(`S${season} offseason did not advance (${phase()})`);
    checkpoint(`S${season} free agency open`);
    const row = {
      offseason: `S${season}->S${season + 1}`,
      depth: await recordDepthResigns(season, seasonId),
      open: {
        ...stars(freeAgents()),
        medianAiRoster: median(aiTeams().map((t) => rosterOf(t).length)),
        aiSpendable: cents(sum(aiTeams().map((t) => Math.max(0, M.AiLogic.aiFaSpendableCap(t.id))))),
        aiRoom: aiRoom(),
      },
    };
    out.market.push(row);

    for (let day = 1; day <= 8 && phase() === 'free_agency'; day += 1) {
      await fire(M.toWorker.ADVANCE_FREE_AGENCY_DAY);
      checkpoint(`S${season} free agency day ${day}`);
    }
    if (phase() === 'free_agency') out.stalls.push(`S${season} free agency never closed`);
    row.close = {
      ...stars(freeAgents()),
      aiSpendable: cents(sum(aiTeams().map((t) => Math.max(0, M.AiLogic.aiFaSpendableCap(t.id))))),
      aiRoom: aiRoom(),
    };
    checkRosters(`S${season} free agency close`, aiTeams(), FA_CLOSE_MIN);
    const caps = M.getPositionCaps('offseason');
    for (const team of aiTeams()) {
      const counts = M.countByPositionGroup(rosterOf(team));
      for (const [group, cap] of Object.entries(caps)) if ((counts[group] ?? 0) > cap) out.overPositionCap.push({ season, teamId: team.id, group, count: counts[group] });
    }

    await req(M.toWorker.FILL_ROSTER_TO_MINIMUM, { teamId: USER });
    for (let w = 0; w < 8 && phase() === 'draft_combine'; w += 1) await fire(M.toWorker.ADVANCE_COMBINE_WEEK);
    checkpoint(`S${season} before draft`);
    await req(M.toWorker.START_DRAFT, {});
    for (let guard = 0; guard < 800 && phase() === 'draft'; guard += 1) {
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
    checkpoint(`S${season + 1} preseason`);
    await cutUserRosterTo53();
    await req(M.toWorker.ADVANCE_WEEK, { skipUserGame: true }, LONG);
    checkpoint(`S${season + 1} week 1`);
    checkRosters(`S${season + 1} week 1`, M.cache.getAllTeams(), WEEK1_MIN);
    if (phase() !== 'regular') out.stalls.push(`S${season + 1} week 1 not reached (${phase()})`);
  };

  return { out, checkpoint, playSeason, offseason };
}

async function runSeed(seed) {
  await loadFreshModules();
  M.Utils.setSeed(seed);
  await req(M.toWorker.NEW_LEAGUE, {
    teams: M.DEFAULT_TEAMS,
    options: { userTeamId: USER, name: `J2d ${seed}`, year: 2026, salaryCap: 301.2, difficulty: 'Normal', settings: { salaryCap: 301.2 } },
  }, LONG);
  const run = makeRun(seed);
  if (phase() === 'preseason') {
    await cutUserRosterTo53();
    await req(M.toWorker.ADVANCE_WEEK, { skipUserGame: true }, LONG);
  }
  run.checkpoint('S1 week 1');
  for (const season of [1, 2]) {
    await run.playSeason(season);
    await run.offseason(season);
    if (run.out.stalls.length > 0) break;
  }
  return run.out;
}

describe('PR J2d: depth re-signings at or below the Day-1 ask through Season 3 Week 1 (worker, two seeds)', () => {
  const reports = [];
  for (const seed of SEEDS) {
    it(`seed ${seed}: no depth deal above its ask, legal cap, full rosters, no stalls`, async () => {
      const r = await runSeed(seed);
      reports.push(r);
      console.log('J2D DEPTH RE-SIGNS', JSON.stringify(r));
      r.market.forEach((after, i) => console.log(`J2D seed ${seed} ${after.offseason}\n  before ${JSON.stringify(BEFORE[seed][i])}\n  after  ${JSON.stringify(after)}`));
      if (REPORT) writeFileSync(REPORT, JSON.stringify(reports, null, 1));

      expect(r.stalls).toEqual([]);
      expect(r.market).toHaveLength(2);
      for (const row of r.market) expect(row.depth.count, row.offseason).toBeGreaterThan(0);
      expect(r.aboveAsk).toEqual([]);
      expect(r.overCap).toEqual([]);
      expect(r.checkpoints).toBeGreaterThan(50);
      expect(r.shortRosters).toEqual([]);
      expect(r.overPositionCap).toEqual([]);
      expect(r.thirdSpecialist).toEqual([]);
    }, 3_600_000);
  }
});
