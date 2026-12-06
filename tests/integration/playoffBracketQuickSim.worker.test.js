/**
 * Playoff bracket authority through the real worker (PR #1809 P1).
 *
 * Reproduces the Quick Sim path a player takes in the postseason: when the
 * user's team has a game, the UI sends WATCH_GAME (the user's game is simulated
 * on its own and written to the schedule), then ADVANCE_WEEK with
 * skipUserGame:true simulates the rest of the week. Every round must advance
 * the real winners of ALL of that round's games, including the user's, and the
 * Super Bowl must be the AFC champion vs the NFC champion. The bracket and the
 * result must survive a reload.
 */
import 'fake-indexeddb/auto';
import fs from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import { loadWorkerModule, dispatchWorker } from '../../src/testSupport/dynastySoakRunner.js';
import { cache } from '../../src/db/cache.js';
import { DEFAULT_TEAMS } from '../../src/data/default-teams.js';
import { toWorker, toUI } from '../../src/worker/protocol.js';

const payloadOf = (msg) => (msg?.payload?._jsonPayload ? JSON.parse(msg.payload._jsonPayload) : msg?.payload);
const confOf = (id) => DEFAULT_TEAMS.find((t) => t.id === Number(id))?.conf;
const abbr = (id) => DEFAULT_TEAMS.find((t) => t.id === Number(id))?.abbr ?? String(id);

function snapshotWeek(week) {
  const entry = (cache.getMeta().schedule?.weeks ?? []).find((w) => w.week === week);
  return (entry?.games ?? []).map((g) => ({
    week,
    gameId: g.gameId ?? null,
    home: Number(g.home), away: Number(g.away),
    homeConf: confOf(g.home), awayConf: confOf(g.away),
    homeScore: g.homeScore ?? null, awayScore: g.awayScore ?? null,
    played: g.played === true,
    neutralSite: g.neutralSite === true,
    winner: g.played ? (Number(g.homeScore) > Number(g.awayScore) ? Number(g.home) : Number(g.away)) : null,
    label: `${abbr(g.away)}@${abbr(g.home)}${g.played ? ` ${g.awayScore}-${g.homeScore}` : ''}`,
  }));
}

/** Optional diagnostics: PLAYOFF_BRACKET_LOG=<file> appends each run's rounds. */
function writeBracketLog(status, log) {
  const file = process.env.PLAYOFF_BRACKET_LOG;
  if (!file) return;
  fs.appendFileSync(file, `${JSON.stringify({ status, rounds: log.map((r) => ({ week: r.week, userPlayed: r.userPlayed, before: r.before, after: r.after })) })}\n`);
}

/** Play one playoff week the way the UI does; returns the WEEK_COMPLETE payload. */
async function playWeek() {
  const meta = cache.getMeta();
  const week = meta.currentWeek;
  const user = Number(meta.userTeamId);
  const entry = meta.schedule.weeks.find((w) => w.week === week);
  const userGame = (entry?.games ?? []).find((g) => !g.played && (Number(g.home) === user || Number(g.away) === user));
  if (userGame) {
    const watched = await dispatchWorker(toWorker.WATCH_GAME, {}, { timeoutMs: 180000 });
    expect(watched.type, `WATCH_GAME week ${week}`).toBe(toUI.PLAY_LOGS);
  }
  const msg = await dispatchWorker(toWorker.ADVANCE_WEEK, { skipUserGame: Boolean(userGame) }, { timeoutMs: 300000 });
  return { week, userPlayed: Boolean(userGame), msg };
}

/** Bracket invariants for one completed round; returns that round's winners. */
function assertRound(games, { week, expectedTeams }) {
  const describe = JSON.stringify(games.map((g) => ({ gameId: g.gameId, game: g.label, homeConf: g.homeConf, awayConf: g.awayConf, winner: g.winner })));
  for (const g of games) {
    expect(g.played, `week ${week} ${g.label} not played: ${describe}`).toBe(true);
    expect(g.home, `week ${week} ${g.label} has the same team on both sides`).not.toBe(g.away);
    expect(Number.isFinite(Number(g.homeScore)) && Number.isFinite(Number(g.awayScore)), `week ${week} ${g.label} missing score`).toBe(true);
    expect(Number(g.homeScore), `week ${week} ${g.label} playoff tie`).not.toBe(Number(g.awayScore));
    if (week < 22) expect(g.homeConf, `week ${week} ${g.label} crosses conferences`).toBe(g.awayConf);
    else {
      expect(g.homeConf, `Super Bowl ${g.label} must be AFC vs NFC`).not.toBe(g.awayConf);
      expect(g.neutralSite, 'Super Bowl must be a neutral-site game').toBe(true);
    }
  }
  const participants = games.flatMap((g) => [g.home, g.away]);
  expect(new Set(participants).size, `week ${week}: a team appears twice: ${describe}`).toBe(participants.length);
  if (expectedTeams) {
    expect([...participants].sort((a, b) => a - b), `week ${week}: participants are not exactly the previous round's advancers: ${describe}`)
      .toEqual([...expectedTeams].sort((a, b) => a - b));
  }
  return games.map((g) => g.winner);
}

beforeAll(async () => {
  await loadWorkerModule();
  await dispatchWorker(toWorker.INIT);
}, 60000);

async function bootToPlayoffs(slotKey, rngSeed) {
  const boot = await dispatchWorker(toWorker.NEW_LEAGUE, { teams: DEFAULT_TEAMS, slotKey, options: { year: 2026, rngSeed, userTeamId: 0, salaryCap: 500 } }, { timeoutMs: 180000 });
  const leagueId = payloadOf(boot).activeLeagueId;
  await dispatchWorker(toWorker.LOAD_SAVE, { leagueId });
  const sim = await dispatchWorker(toWorker.SIM_TO_PHASE, { targetPhase: 'playoffs' }, { timeoutMs: 900000 });
  expect(sim.type).toBe(toUI.FULL_STATE);
  expect(cache.getMeta()).toMatchObject({ phase: 'playoffs', currentWeek: 19 });
  return leagueId;
}

/**
 * Play the whole postseason. `userFor(week, seeds)` names the user's team for
 * that week (or null to keep it), so one league covers the user's Wild Card
 * game, the bye seed's Divisional game and the user's own Super Bowl.
 */
async function runPostseason(leagueId, userFor) {
  const seeds = cache.getMeta().playoffSeeds;
  const regular = Object.fromEntries(cache.getAllTeams().map((t) => [t.id, { wins: t.wins ?? 0, losses: t.losses ?? 0 }]));
  const byes = Object.values(seeds).map((confSeeds) => Number(confSeeds[0].teamId));

  const log = [];
  let advancers = null;
  let userPlayedAny = false;
  for (const week of [19, 20, 21, 22]) {
    const userTeamId = userFor(week, seeds);
    if (userTeamId != null) cache.setMeta({ userTeamId: Number(userTeamId) });
    const before = snapshotWeek(week);
    const { userPlayed, msg } = await playWeek();
    userPlayedAny ||= userPlayed;
    expect(msg.type, `ADVANCE_WEEK week ${week}: ${JSON.stringify(msg.payload)}`).toBe(toUI.WEEK_COMPLETE);
    const games = snapshotWeek(week);
    log.push({ week, userPlayed, before: before.map((g) => g.label), after: games.map((g) => g.label) });
    let winners;
    try {
      winners = assertRound(games, { week, expectedTeams: advancers });
    } catch (error) {
      writeBracketLog(`failed at week ${week}`, log);
      throw error;
    }
    advancers = week === 19 ? [...winners, ...byes] : winners;
    if (week < 22) {
      expect(cache.getMeta(), `after week ${week}: ${JSON.stringify(log)}`).toMatchObject({ phase: 'playoffs', currentWeek: week + 1 });
    }
  }
  expect(userPlayedAny).toBe(true);
  writeBracketLog('passed', log);
  const meta = cache.getMeta();
  expect(meta.phase).toBe('offseason_resign');
  const [sb] = snapshotWeek(22);
  const championId = Number(meta.championTeamId);
  const runnerUpId = Number(meta.runnerUpTeamId);
  expect(championId).toBe(sb.winner);
  expect(runnerUpId).toBe(sb.winner === sb.home ? sb.away : sb.home);
  expect(championId).not.toBe(runnerUpId);

  // Records reconcile: team records stay exactly the regular season; playoff
  // wins/losses come from the bracket alone (one W per playoff win, one L per
  // playoff loss) and are never folded into the standings.
  const playoffGames = [19, 20, 21, 22].flatMap(snapshotWeek);
  let playoffWinTotal = 0;
  let playoffLossTotal = 0;
  for (const team of cache.getAllTeams()) {
    const wins = playoffGames.filter((g) => g.winner === team.id).length;
    const losses = playoffGames.filter((g) => (g.home === team.id || g.away === team.id) && g.winner !== team.id).length;
    playoffWinTotal += wins;
    playoffLossTotal += losses;
    if (team.id === championId) expect({ team: team.abbr, losses }).toEqual({ team: team.abbr, losses: 0 });
    expect({ team: team.abbr, wins: team.wins, losses: team.losses })
      .toEqual({ team: team.abbr, wins: regular[team.id].wins, losses: regular[team.id].losses });
  }
  expect({ playoffWinTotal, playoffLossTotal }).toEqual({ playoffWinTotal: 13, playoffLossTotal: 13 });

  // Persistence: the same bracket, result, champion and records after a reload.
  const bracketBefore = JSON.stringify(playoffGames);
  const recordsBefore = JSON.stringify(cache.getAllTeams().map((t) => [t.id, t.wins, t.losses]));
  await dispatchWorker(toWorker.SAVE_NOW);
  await dispatchWorker(toWorker.LOAD_SAVE, { leagueId });
  expect(JSON.stringify([19, 20, 21, 22].flatMap(snapshotWeek))).toBe(bracketBefore);
  expect(JSON.stringify(cache.getAllTeams().map((t) => [t.id, t.wins, t.losses]))).toBe(recordsBefore);
  expect(cache.getMeta()).toMatchObject({ championTeamId: championId, runnerUpTeamId: runnerUpId, phase: 'offseason_resign' });
  return log;
}

describe('playoff bracket keeps every result when the user Quick Sims its own games', () => {
  // One league (a full regular season costs ~90 s) covers three user paths:
  //   week 19: the user is the AFC #2 seed and Quick-Sims its Wild Card game;
  //   week 20: the user is the AFC #1 seed (bye) and Quick-Sims its Divisional game;
  //   week 22: the user is a Super Bowl team and Quick-Sims the week's ONLY
  //            game, so ADVANCE_WEEK has nothing left to simulate.
  it('every round advances all winners (user Wild Card, bye-seed Divisional and own Super Bowl) and survives reload', async () => {
    const leagueId = await bootToPlayoffs('save_slot_7', 1919);
    const afcKey = String(DEFAULT_TEAMS.find((t) => t.id === 0).conf);
    const log = await runPostseason(leagueId, (week, seeds) => {
      if (week === 19) return seeds[afcKey][1].teamId;
      if (week === 20) return seeds[afcKey][0].teamId;
      if (week === 22) return snapshotWeek(22)[0].home;
      return null;
    });
    expect(log.filter((r) => r.userPlayed).map((r) => r.week)).toEqual(expect.arrayContaining([19, 20, 22]));
  }, 1500000);
});
