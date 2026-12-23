/**
 * PR J2a — dead-cap booking through the real worker protocol: 32 teams, two
 * full seasons and offseasons to Season 3 Week 1, on seeds 1684 and 20260613.
 *
 *   - every retiree's unamortized signing bonus is booked on his team, minus
 *     the season just played unless he was extended that same offseason. The
 *     expected amount is worked out here from the contracts at the moment of
 *     retirement, not read back from the booking code;
 *   - no team is over the hard cap by more than $1 at any checkpoint (free
 *     agency open, each free agency day, draft, preseason, every
 *     regular-season week);
 *   - the league never fails to advance.
 *
 * Soak tier (several minutes per seed): runs under `npm run test:soak`.
 * Set J2A_REPORT=<path> to write the measured outcome as JSON.
 */
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it, vi } from 'vitest';
import { writeFileSync } from 'node:fs';

const T = (globalThis.__J2A = { onRetirements: null });

vi.mock('../../src/core/retirement-system.js', async () => {
  const actual = await vi.importActual('../../src/core/retirement-system.js');
  return {
    ...actual,
    evaluateRetirements: (players) => {
      const result = actual.evaluateRetirements(players);
      globalThis.__J2A.onRetirements?.(players, result.retirements);
      return result;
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
  };
  await M.loadWorkerModule();
  await req(M.toWorker.INIT, {});
}

const USER = 0;
const SEEDS = [1684, 20260613];
const LONG = { timeoutMs: 1_800_000 };
const REPORT = process.env.J2A_REPORT || null;
const ONE_DOLLAR = 1e-6; // cap figures are in $M
const cents = (n) => Math.round(n * 100) / 100;
const req = (type, payload = {}, opts = {}) => M.dispatchWorker(type, payload, { timeoutMs: 600_000, ...opts });
async function fire(type, payload = {}) {
  globalThis.self.onmessage({ data: { type, payload } });
  return req(M.toWorker.REQUEST_FULL_STATE, {});
}
const phase = () => M.cache.getMeta().phase;

async function cutUserRosterTo53() {
  const roster = M.cache.getPlayersByTeam(USER).slice().sort((a, b) => (a.ovr - b.ovr) || String(a.id).localeCompare(String(b.id)));
  const extra = roster.length - 53;
  if (extra > 0) await req(M.toWorker.BULK_RELEASE_PLAYERS, { teamId: USER, playerIds: roster.slice(0, extra).map((p) => p.id) });
  if (M.cache.getPlayersByTeam(USER).length < 53) await req(M.toWorker.FILL_ROSTER_TO_MINIMUM, { teamId: USER });
}

/** Dead cap a retiree should leave: annual proration x years left after the season just played. */
function expectedDeadCap(player) {
  const c = player.contract ?? {};
  const prorationYears = Number(c.bonusProrationYears ?? c.yearsTotal ?? c.years ?? 1);
  // Years of a rookie deal past its proration window (a fifth year) carry no bonus.
  const outsideWindow = Math.max(0, Number(c.yearsTotal ?? prorationYears) - prorationYears);
  const played = ['extended', 'tagged', 'franchise_tagged', 'rfa_tendered'].includes(player.extensionDecision) ? 0 : 1;
  const left = Math.max(0, Number(c.years ?? 0) - played - outsideWindow);
  return (Number(c.signingBonus ?? 0) / prorationYears) * left;
}

function makeRun(seed) {
  const out = { seed, retirements: [], checkpoints: 0, overCap: [], stalls: [], aiTrades: 0 };

  const checkpoint = (label) => {
    out.checkpoints += 1;
    const cap = M.resolveAiTradeHardCap(M.cache.getMeta());
    for (const team of M.cache.getAllTeams()) {
      const over = M.computeLegalityCapUsed(team, M.cache.getPlayersByTeam(team.id)) - cap;
      if (over > ONE_DOLLAR) out.overCap.push({ label, teamId: team.id, overDollars: Math.round(over * 1e6) });
    }
  };

  /** One full season: every regular-season week is its own checkpoint. */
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

  const retire = async (season) => {
    const seasonId = M.cache.getMeta().currentSeasonId;
    const deadCapBefore = new Map();
    const expected = new Map(); // teamId -> dead cap
    let expectedTotal = 0;
    T.onRetirements = (players, retirements) => {
      const byId = new Map(players.map((p) => [String(p.id), p]));
      for (const team of M.cache.getAllTeams()) deadCapBefore.set(Number(team.id), Number(team.deadCap ?? 0));
      for (const row of retirements) {
        const player = byId.get(String(row.id));
        if (player?.teamId == null) continue;
        const dead = expectedDeadCap(player);
        expectedTotal += dead;
        expected.set(Number(player.teamId), (expected.get(Number(player.teamId)) ?? 0) + dead);
      }
    };
    await req(M.toWorker.ADVANCE_OFFSEASON, {}, LONG);
    T.onRetirements = null;
    if (phase() !== 'free_agency') out.stalls.push(`S${season} offseason did not advance (${phase()})`);

    const rows = (await M.Transactions.bySeason(seasonId)).filter((t) => t.type === 'RETIREMENT' && Number(t.details?.deadCap) > 0);
    // Later AI cuts can only add to a team's dead cap, so it must be at least this high.
    const missing = [...expected].filter(([teamId, dead]) => (
      Number(M.cache.getTeam(teamId).deadCap ?? 0) < deadCapBefore.get(teamId) + dead - 0.05
    ));
    out.retirements.push({
      season,
      expected: cents(expectedTotal),
      booked: cents(rows.reduce((sum, t) => sum + Number(t.details.deadCap), 0)),
      players: rows.length,
      largestTeam: cents(Math.max(0, ...expected.values())),
      teamsMissingDeadCap: missing,
    });
  };

  const offseason = async (season) => {
    await retire(season);
    checkpoint(`S${season} free agency open`);
    for (let day = 1; day <= 8 && phase() === 'free_agency'; day += 1) {
      await fire(M.toWorker.ADVANCE_FREE_AGENCY_DAY);
      checkpoint(`S${season} free agency day ${day}`);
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
    if (phase() !== 'regular') out.stalls.push(`S${season + 1} week 1 not reached (${phase()})`);
  };

  return { out, checkpoint, playSeason, offseason };
}

async function runSeed(seed) {
  await loadFreshModules();
  M.Utils.setSeed(seed);
  await req(M.toWorker.NEW_LEAGUE, {
    teams: M.DEFAULT_TEAMS,
    options: { userTeamId: USER, name: `J2a ${seed}`, year: 2026, salaryCap: 301.2, difficulty: 'Normal', settings: { salaryCap: 301.2 } },
  }, LONG);
  const run = makeRun(seed);
  if (phase() === 'preseason') {
    await cutUserRosterTo53();
    await req(M.toWorker.ADVANCE_WEEK, { skipUserGame: true }, LONG);
  }
  run.checkpoint('S1 week 1');
  for (const season of [1, 2]) {
    await run.playSeason(season);
    run.out.aiTrades += (await M.Transactions.bySeason(M.cache.getMeta().currentSeasonId)).filter((t) => t.type === 'TRADE').length / 2;
    await run.offseason(season);
    if (run.out.stalls.length > 0) break;
  }
  return run.out;
}

describe('PR J2a: dead-cap booking stays legal through Season 3 Week 1 (worker, two seeds)', () => {
  const reports = [];
  // Order matters: the retirement mock keeps the first seed's random state, and
  // it is in this order that 20260613 left MIN $2,653 over the cap in the
  // Season 2 preseason and the season could not start.
  for (const seed of SEEDS) {
    it(`seed ${seed}: retirement dead cap is booked, no team is over the cap, no week stalls`, async () => {
      const r = await runSeed(seed);
      reports.push(r);
      console.log('J2A DEAD CAP', JSON.stringify(r));
      if (REPORT) writeFileSync(REPORT, JSON.stringify(reports, null, 1));

      expect(r.stalls).toEqual([]);
      expect(r.overCap).toEqual([]);
      expect(r.checkpoints).toBeGreaterThan(50);
      expect(r.retirements).toHaveLength(2);
      for (const row of r.retirements) {
        // Rows are stored to the cent, so allow half a cent per player.
        expect(Math.abs(row.booked - row.expected), JSON.stringify(row)).toBeLessThanOrEqual(0.02 + row.players * 0.005);
        expect(row.teamsMissingDeadCap, JSON.stringify(row)).toEqual([]);
        if (row.expected > 0.01) expect(row.booked).toBeGreaterThan(0);
      }
      // The run is only meaningful if someone retired with bonus money left.
      expect(r.retirements.some((row) => row.booked > 0)).toBe(true);
    }, 3_600_000);
  }
});
