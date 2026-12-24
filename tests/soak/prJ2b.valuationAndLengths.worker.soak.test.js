/**
 * PR J2b — one positional price table and gentle Day-0 contract lengths,
 * through the real worker protocol: 32 teams, two full seasons and offseasons
 * to Season 3 Week 1, on seeds 1684 and 20260613.
 *
 *   - Day-0 contracts: the age caps hold (30-31: 4 years, 32-33: 3, 34+: 2) and
 *     no contract starts with a signing bonus;
 *   - kickers and punters stay cheap against QBs and starters, at Day 0 and in
 *     the free-agent ask both times free agency opens;
 *   - no team is over the hard cap by more than $1 at any checkpoint and the
 *     league never fails to advance.
 *
 * The unsigned-star numbers at free-agency close are measured and logged for
 * PR J2c, not asserted.
 *
 * Soak tier (several minutes per seed): runs under `npm run test:soak`.
 * Set J2B_REPORT=<path> to write the measured outcome as JSON.
 */
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it, vi } from 'vitest';
import { writeFileSync } from 'node:fs';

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
    AiLogic: (await import('../../src/core/ai-logic.js')).default,
  };
  await M.loadWorkerModule();
  await req(M.toWorker.INIT, {});
}

const USER = 0;
const SEEDS = [1684, 20260613];
const LONG = { timeoutMs: 1_800_000 };
const REPORT = process.env.J2B_REPORT || null;
const ONE_DOLLAR = 1e-6; // cap figures are in $M
const SPECIALISTS = new Set(['K', 'P']);
const AGE_BUCKETS = [['<=25', 0, 25], ['26-29', 26, 29], ['30-33', 30, 33], ['34+', 34, 99]];

const cents = (n) => Math.round(n * 100) / 100;
const mean = (a) => (a.length ? a.reduce((s, v) => s + v, 0) / a.length : 0);
const maxYearsAt = (age) => (age >= 34 ? 2 : age >= 32 ? 3 : age >= 30 ? 4 : 5);
const req = (type, payload = {}, opts = {}) => M.dispatchWorker(type, payload, { timeoutMs: 600_000, ...opts });
async function fire(type, payload = {}) {
  globalThis.self.onmessage({ data: { type, payload } });
  return req(M.toWorker.REQUEST_FULL_STATE, {});
}
const phase = () => M.cache.getMeta().phase;
const rostered = () => M.cache.getAllPlayers().filter((p) => p.teamId != null && Number(p.teamId) >= 0 && p.contract);
const freeAgents = () => M.cache.getAllPlayers().filter((p) => M.isSignableFreeAgent(p));

async function cutUserRosterTo53() {
  const roster = M.cache.getPlayersByTeam(USER).slice().sort((a, b) => (a.ovr - b.ovr) || String(a.id).localeCompare(String(b.id)));
  const extra = roster.length - 53;
  if (extra > 0) await req(M.toWorker.BULK_RELEASE_PLAYERS, { teamId: USER, playerIds: roster.slice(0, extra).map((p) => p.id) });
  if (M.cache.getPlayersByTeam(USER).length < 53) await req(M.toWorker.FILL_ROSTER_TO_MINIMUM, { teamId: USER });
}

function contractTable(players) {
  const years = (p) => Number(p.contract.years);
  const expiring = players.filter((p) => years(p) <= 1);
  return {
    players: players.length,
    byAge: Object.fromEntries(AGE_BUCKETS.map(([label, lo, hi]) => {
      const y = players.filter((p) => p.age >= lo && p.age <= hi).map(years);
      return [label, { count: y.length, mean: cents(mean(y)), min: Math.min(...y), max: Math.max(...y) }];
    })),
    age34PlusWithTwoOrMore: players.filter((p) => p.age >= 34 && years(p) >= 2).length,
    expiringAfterSeason1: expiring.length,
    expiring85Plus: expiring.filter((p) => p.ovr >= 85).length,
    withSigningBonus: players.filter((p) => Number(p.contract.signingBonus) > 0).length,
    overAgeCap: players.filter((p) => years(p) > maxYearsAt(p.age)).length,
  };
}

/** Day-1 ask of a free agent as an annual cap hit; `pos` prices him at another position. */
function dayOneCapHit(p, pool, pos = p.pos) {
  const { ask } = M.buildFaDecisionAsk({ ...p, pos }, { pool, day: 1 });
  return ask.baseAnnual + ask.signingBonus / Math.max(1, ask.yearsTotal);
}
const aiTeams = () => M.cache.getAllTeams().filter((t) => Number(t.id) !== USER);
const maxAiRoom = () => cents(Math.max(...aiTeams().map((t) => Number(t.capRoom ?? 0))));
const starCount = (list) => ({
  over85: list.filter((p) => p.ovr >= 85).length,
  over90: list.filter((p) => p.ovr >= 90).length,
  specialists85: list.filter((p) => p.ovr >= 85 && SPECIALISTS.has(p.pos)).length,
  specialists90: list.filter((p) => p.ovr >= 90 && SPECIALISTS.has(p.pos)).length,
});

function makeRun(seed) {
  const out = { seed, day0: null, week1: null, market: [], retirementDeadCap: [], checkpoints: 0, overCap: [], stalls: [] };

  const checkpoint = (label) => {
    out.checkpoints += 1;
    const cap = M.resolveAiTradeHardCap(M.cache.getMeta());
    for (const team of M.cache.getAllTeams()) {
      const over = M.computeLegalityCapUsed(team, M.cache.getPlayersByTeam(team.id)) - cap;
      if (over > ONE_DOLLAR) out.overCap.push({ label, teamId: team.id, overDollars: Math.round(over * 1e6) });
    }
  };

  const recordDay0 = () => {
    const players = rostered();
    const pay = (list) => cents(mean(list.map((p) => Number(p.contract.baseAnnual))));
    out.day0 = {
      rngState: M.Utils.getSeed(),
      ...contractTable(players),
      meanPay: {
        specialists: pay(players.filter((p) => SPECIALISTS.has(p.pos))),
        quarterbacks: pay(players.filter((p) => p.pos === 'QB')),
        starters: pay(players.filter((p) => p.ovr >= 80 && !SPECIALISTS.has(p.pos))),
      },
    };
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

  const recordFaOpen = (season) => {
    const pool = freeAgents();
    const stars = pool.filter((p) => p.ovr >= 85);
    // What a specialist asks for against the same player asking as a linebacker.
    const discounts = pool.filter((p) => SPECIALISTS.has(p.pos) && p.ovr >= 75)
      .map((p) => dayOneCapHit(p, pool) / dayOneCapHit(p, pool, 'LB'));
    const quarterbackHits = pool.filter((p) => p.pos === 'QB' && p.ovr >= 80).map((p) => dayOneCapHit(p, pool));
    const row = {
      offseason: `S${season}->S${season + 1}`,
      open: { pool: pool.length, ...starCount(pool) },
      starDay1CapHits: cents(stars.reduce((sum, p) => sum + dayOneCapHit(p, pool), 0)),
      highestDay1Ask: cents(Math.max(0, ...pool.map((p) => dayOneCapHit(p, pool)))),
      aiSpendable: cents(aiTeams().reduce((sum, t) => sum + Math.max(0, M.AiLogic.aiFaSpendableCap(t.id)), 0)),
      specialistAsk: {
        count: discounts.length,
        worstShareOfLinebackerAsk: cents(Math.max(0, ...discounts)),
        highest: cents(Math.max(0, ...pool.filter((p) => SPECIALISTS.has(p.pos)).map((p) => dayOneCapHit(p, pool)))),
        meanQuarterback80: cents(mean(quarterbackHits)),
      },
      maxAiRoom: { open: maxAiRoom() },
    };
    out.market.push(row);
    return row;
  };

  const offseason = async (season) => {
    const seasonId = M.cache.getMeta().currentSeasonId;
    await req(M.toWorker.ADVANCE_OFFSEASON, {}, LONG);
    if (phase() !== 'free_agency') out.stalls.push(`S${season} offseason did not advance (${phase()})`);
    const retired = (await M.Transactions.bySeason(seasonId)).filter((t) => t.type === 'RETIREMENT' && Number(t.details?.deadCap) > 0);
    out.retirementDeadCap.push({ season, players: retired.length, booked: cents(retired.reduce((s, t) => s + Number(t.details.deadCap), 0)) });
    checkpoint(`S${season} free agency open`);

    const row = recordFaOpen(season);
    for (let day = 1; day <= 8 && phase() === 'free_agency'; day += 1) {
      await fire(M.toWorker.ADVANCE_FREE_AGENCY_DAY);
      row.maxAiRoom[phase() === 'free_agency' ? `endOfDay${day}` : 'close'] = maxAiRoom();
      checkpoint(`S${season} free agency day ${day}`);
    }
    const unsigned = freeAgents();
    row.close = { pool: unsigned.length, ...starCount(unsigned) };
    row.close.starDay1CapHits = cents(unsigned.filter((p) => p.ovr >= 85).reduce((sum, p) => sum + dayOneCapHit(p, unsigned), 0));
    row.close.over85ByPosition = unsigned.filter((p) => p.ovr >= 85).reduce((acc, p) => ({ ...acc, [p.pos]: (acc[p.pos] ?? 0) + 1 }), {});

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
    if (phase() !== 'regular') out.stalls.push(`S${season + 1} week 1 not reached (${phase()})`);
  };

  return { out, checkpoint, recordDay0, playSeason, offseason };
}

async function runSeed(seed) {
  await loadFreshModules();
  M.Utils.setSeed(seed);
  await req(M.toWorker.NEW_LEAGUE, {
    teams: M.DEFAULT_TEAMS,
    options: { userTeamId: USER, name: `J2b ${seed}`, year: 2026, salaryCap: 301.2, difficulty: 'Normal', settings: { salaryCap: 301.2 } },
  }, LONG);
  const run = makeRun(seed);
  run.recordDay0();
  if (phase() === 'preseason') {
    await cutUserRosterTo53();
    await req(M.toWorker.ADVANCE_WEEK, { skipUserGame: true }, LONG);
  }
  run.out.week1 = contractTable(rostered());
  run.checkpoint('S1 week 1');
  for (const season of [1, 2]) {
    await run.playSeason(season);
    await run.offseason(season);
    if (run.out.stalls.length > 0) break;
  }
  return run.out;
}

describe('PR J2b: positional prices and Day-0 lengths through Season 3 Week 1 (worker, two seeds)', () => {
  const reports = [];
  for (const seed of SEEDS) {
    it(`seed ${seed}: legal cap, no stalls, cheap specialists, age-capped Day-0 lengths`, async () => {
      const r = await runSeed(seed);
      reports.push(r);
      console.log('J2B VALUATION', JSON.stringify(r));
      if (REPORT) writeFileSync(REPORT, JSON.stringify(reports, null, 1));

      expect(r.stalls).toEqual([]);
      expect(r.overCap).toEqual([]);
      expect(r.checkpoints).toBeGreaterThan(50);

      for (const table of [r.day0, r.week1]) {
        expect(table.players).toBeGreaterThan(1500);
        expect(table.overAgeCap).toBe(0);
        expect(table.withSigningBonus).toBe(0);
        // The caps are gentle: under-30s keep five-year deals.
        expect(table.byAge['<=25'].max).toBe(5);
        expect(table.byAge['26-29'].max).toBe(5);
      }
      expect(r.day0.meanPay.specialists).toBeLessThan(r.day0.meanPay.quarterbacks * 0.5);
      expect(r.day0.meanPay.specialists).toBeLessThan(r.day0.meanPay.starters * 0.5);

      expect(r.market).toHaveLength(2);
      for (const row of r.market) {
        if (row.specialistAsk.count === 0) continue;
        expect(row.specialistAsk.worstShareOfLinebackerAsk, JSON.stringify(row)).toBeLessThan(0.7);
        if (row.specialistAsk.meanQuarterback80 > 0) {
          expect(row.specialistAsk.highest, JSON.stringify(row)).toBeLessThan(row.specialistAsk.meanQuarterback80 * 0.6);
        }
      }
    }, 3_600_000);
  }
});
