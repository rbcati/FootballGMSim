/**
 * Regular-season-only standings through the real worker (Roadmap PR 1).
 *
 * Team wins/losses/ties/ptsFor/ptsAgainst and the division/conference records
 * the standings tiebreakers derive from the schedule are REGULAR-SEASON
 * standings. Playoff games used to be folded into them by
 * applyGameResultToCache, so a Super Bowl champion finished at e.g. 17-7 and
 * the standings tiebreakers counted playoff rematches as division/conference
 * games.
 *
 * This plays a full 17-game regular season, snapshots every team's
 * regular-season standings at the end of Week 18, plays the entire postseason
 * through the Super Bowl (the user's own playoff games through WATCH_GAME, the
 * rest through ADVANCE_WEEK, so both result write paths run), and asserts:
 *   - the regular-season standings are byte-for-byte unchanged after the
 *     Super Bowl and after SAVE_NOW -> LOAD_SAVE;
 *   - the postseason is still fully represented by the bracket (schedule weeks
 *     19-22), the Games archive and meta.championTeamId, with no
 *     double-counting after a reload.
 */
import 'fake-indexeddb/auto';
import { beforeAll, describe, expect, it } from 'vitest';
import { loadWorkerModule, dispatchWorker } from '../../src/testSupport/dynastySoakRunner.js';
import { cache } from '../../src/db/cache.js';
import { Games } from '../../src/db/index.js';
import { DEFAULT_TEAMS } from '../../src/data/default-teams.js';
import { toWorker, toUI } from '../../src/worker/protocol.js';
import { buildTiebreakContext, sortStandingsRows } from '../../src/views/standingsView.js';

const payloadOf = (msg) => (msg?.payload?._jsonPayload ? JSON.parse(msg.payload._jsonPayload) : msg?.payload);
const confOf = (id) => DEFAULT_TEAMS.find((t) => t.id === Number(id))?.conf;

const PLAYOFF_ROUNDS = Object.freeze([
  { week: 19, round: 'wildcard', games: 6 },
  { week: 20, round: 'divisional', games: 4 },
  { week: 21, round: 'conference', games: 2 },
  { week: 22, round: 'superbowl', games: 1 },
]);

/**
 * Every regular-season standings field for all teams: the cached team record
 * plus the division / conference / head-to-head records the standings
 * tiebreaker chain derives from the schedule, and the worker's ordering.
 */
function regularSeasonStandingsSnapshot() {
  const meta = cache.getMeta();
  const teams = [...cache.getAllTeams()].sort((a, b) => a.id - b.id);
  const ctx = buildTiebreakContext(teams, meta.schedule);
  const rows = teams.map((t) => {
    const c = ctx.get(Number(t.id));
    return {
      id: t.id,
      abbr: t.abbr,
      wins: t.wins ?? 0,
      losses: t.losses ?? 0,
      ties: t.ties ?? 0,
      pointsFor: t.ptsFor ?? 0,
      pointsAgainst: t.ptsAgainst ?? 0,
      divisionWins: c.divW,
      divisionLosses: c.divL,
      divisionTies: c.divT,
      conferenceWins: c.confW,
      conferenceLosses: c.confL,
      conferenceTies: c.confT,
      headToHead: [...c.h2h.entries()].sort(([a], [b]) => a - b),
      strengthOfSchedule: c.sos,
    };
  });
  const order = sortStandingsRows(
    teams.map((t) => ({ id: t.id, conf: t.conf, div: t.div, wins: t.wins ?? 0, losses: t.losses ?? 0, ties: t.ties ?? 0, pf: t.ptsFor ?? 0, pa: t.ptsAgainst ?? 0 })),
    meta.schedule,
    Number(meta.globalSeed ?? 0),
  ).map((r) => r.id);
  return { rows, order };
}

function playoffGames(week) {
  const entry = (cache.getMeta().schedule?.weeks ?? []).find((w) => w.week === week);
  return (entry?.games ?? []).map((g) => {
    const home = Number(g.home);
    const away = Number(g.away);
    const hs = Number(g.homeScore);
    const as = Number(g.awayScore);
    return {
      week, home, away, homeScore: hs, awayScore: as,
      played: g.played === true,
      round: g.round ?? null,
      winner: hs > as ? home : away,
      loser: hs > as ? away : home,
    };
  });
}

/** Playoff W/L per team, derived only from the bracket (schedule weeks 19-22). */
function bracketRecords() {
  const out = new Map();
  const bump = (id, key) => {
    const cur = out.get(id) ?? { wins: 0, losses: 0 };
    cur[key] += 1;
    out.set(id, cur);
  };
  for (const { week } of PLAYOFF_ROUNDS) {
    for (const g of playoffGames(week)) {
      bump(g.winner, 'wins');
      bump(g.loser, 'losses');
    }
  }
  return out;
}

/** Play one playoff week the way the UI's Quick Sim does. */
async function playPlayoffWeek() {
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
  expect(msg.type, `ADVANCE_WEEK week ${week}: ${JSON.stringify(msg.payload)?.slice(0, 500)}`).toBe(toUI.WEEK_COMPLETE);
  return Boolean(userGame);
}

beforeAll(async () => {
  await loadWorkerModule();
  await dispatchWorker(toWorker.INIT);
}, 60000);

describe('standings count regular-season games only', () => {
  it('17-game regular-season records are identical after the Super Bowl and after a save/load cycle', async () => {
    const boot = await dispatchWorker(toWorker.NEW_LEAGUE, { teams: DEFAULT_TEAMS, slotKey: 'save_slot_6', options: { year: 2026, rngSeed: 4242, userTeamId: 0, salaryCap: 500 } }, { timeoutMs: 180000 });
    const leagueId = payloadOf(boot).activeLeagueId;
    await dispatchWorker(toWorker.LOAD_SAVE, { leagueId });
    const sim = await dispatchWorker(toWorker.SIM_TO_PHASE, { targetPhase: 'playoffs' }, { timeoutMs: 900000 });
    expect(sim.type).toBe(toUI.FULL_STATE);
    expect(cache.getMeta()).toMatchObject({ phase: 'playoffs', currentWeek: 19 });

    // ── 1. The complete regular season was played: 32 teams × 17 games ──────
    const teams = cache.getAllTeams();
    expect(teams).toHaveLength(32);
    for (const t of teams) {
      expect((t.wins ?? 0) + (t.losses ?? 0) + (t.ties ?? 0), `${t.abbr} regular-season games`).toBe(17);
    }
    const regularWeeks = cache.getMeta().schedule.weeks.filter((w) => w.week >= 1 && w.week <= 18);
    expect(regularWeeks).toHaveLength(18);
    expect(regularWeeks.flatMap((w) => w.games).every((g) => g.played === true)).toBe(true);
    // No postseason game has been played yet.
    expect(playoffGames(19).every((g) => !g.played)).toBe(true);

    const week18 = regularSeasonStandingsSnapshot();
    const totalW = week18.rows.reduce((s, r) => s + r.wins, 0);
    const totalL = week18.rows.reduce((s, r) => s + r.losses, 0);
    const totalT = week18.rows.reduce((s, r) => s + r.ties, 0);
    expect(totalW).toBe(totalL);
    expect(totalW + totalL + totalT).toBe(32 * 17);
    for (const r of week18.rows) {
      expect(r.divisionWins + r.divisionLosses + r.divisionTies, `${r.abbr} division games`).toBe(6);
      expect(r.conferenceWins + r.conferenceLosses + r.conferenceTies, `${r.abbr} conference games`).toBe(12);
    }
    const seeds = structuredClone(cache.getMeta().playoffSeeds);

    // ── 2. The full postseason through the Super Bowl ───────────────────────
    // The user follows the AFC #2 seed (a Wild Card team) so at least one
    // playoff game goes through WATCH_GAME as well as ADVANCE_WEEK.
    const afcKey = String(DEFAULT_TEAMS.find((t) => t.id === 0).conf);
    cache.setMeta({ userTeamId: Number(seeds[afcKey][1].teamId) });
    let userPlayedAny = false;
    let advancers = null;
    for (const { week, round, games } of PLAYOFF_ROUNDS) {
      expect(cache.getMeta()).toMatchObject({ phase: 'playoffs', currentWeek: week });
      userPlayedAny = (await playPlayoffWeek()) || userPlayedAny;
      const played = playoffGames(week);
      expect(played, `week ${week} ${round} games`).toHaveLength(games);
      for (const g of played) {
        expect(g.played, `week ${week} game ${g.away}@${g.home} played`).toBe(true);
        expect(g.round).toBe(round);
        expect(g.homeScore, `week ${week} playoff tie`).not.toBe(g.awayScore);
      }
      const participants = played.flatMap((g) => [g.home, g.away]).sort((a, b) => a - b);
      if (week === 20) {
        const byes = Object.values(seeds).map((s) => Number(s[0].teamId));
        expect(participants).toEqual([...advancers, ...byes].sort((a, b) => a - b));
      } else if (advancers) {
        expect(participants).toEqual([...advancers].sort((a, b) => a - b));
      }
      advancers = played.map((g) => g.winner);

      // Mid-postseason: regular-season standings are untouched every round.
      expect(regularSeasonStandingsSnapshot(), `standings after week ${week}`).toEqual(week18);
    }
    expect(userPlayedAny, 'the user played a playoff game via WATCH_GAME').toBe(true);

    // Super Bowl: AFC champion vs NFC champion, champion recorded in meta.
    const [sb] = playoffGames(22);
    const confChamps = playoffGames(21).map((g) => g.winner);
    expect([sb.home, sb.away].sort((a, b) => a - b)).toEqual([...confChamps].sort((a, b) => a - b));
    expect(confOf(sb.home)).not.toBe(confOf(sb.away));
    const meta = cache.getMeta();
    expect(meta.phase).toBe('offseason_resign');
    expect(Number(meta.championTeamId)).toBe(sb.winner);
    expect(Number(meta.runnerUpTeamId)).toBe(sb.loser);

    // ── 3. Regular-season standings are exactly the Week 18 snapshot ────────
    const afterSuperBowl = regularSeasonStandingsSnapshot();
    expect(afterSuperBowl).toEqual(week18);
    for (const t of cache.getAllTeams()) {
      expect((t.wins ?? 0) + (t.losses ?? 0) + (t.ties ?? 0), `${t.abbr} after the Super Bowl`).toBe(17);
    }

    // Postseason outcomes remain available from the bracket: 13 games, the
    // champion 4-0 (or 3-0 with a bye), every other playoff team exactly 1 L.
    const playoffRecords = bracketRecords();
    const champion = playoffRecords.get(sb.winner);
    expect(champion.losses).toBe(0);
    expect(champion.wins).toBeGreaterThanOrEqual(3);
    expect([...playoffRecords.values()].reduce((s, r) => s + r.wins, 0)).toBe(13);
    expect([...playoffRecords.values()].reduce((s, r) => s + r.losses, 0)).toBe(13);
    expect(playoffRecords.size).toBe(14);
    const playoffRecordJson = JSON.stringify([...playoffRecords.entries()].sort(([a], [b]) => a - b));

    // ── 4. SAVE_NOW -> LOAD_SAVE: same standings, same postseason, no double count
    await dispatchWorker(toWorker.SAVE_NOW);
    const loaded = await dispatchWorker(toWorker.LOAD_SAVE, { leagueId });
    expect(loaded.type).toBe(toUI.FULL_STATE);
    expect(regularSeasonStandingsSnapshot()).toEqual(week18);
    expect(JSON.stringify([...bracketRecords().entries()].sort(([a], [b]) => a - b))).toBe(playoffRecordJson);
    expect(cache.getMeta()).toMatchObject({ championTeamId: sb.winner, runnerUpTeamId: sb.loser, phase: 'offseason_resign' });

    // The UI's view state carries the same 17-game records.
    const viewTeams = payloadOf(loaded)?.teams ?? [];
    expect(viewTeams).toHaveLength(32);
    for (const vt of viewTeams) {
      const snap = week18.rows.find((r) => r.id === vt.id);
      expect({ id: vt.id, wins: vt.wins, losses: vt.losses, ties: vt.ties ?? 0 })
        .toEqual({ id: snap.id, wins: snap.wins, losses: snap.losses, ties: snap.ties });
    }

    // The Games archive holds each postseason game exactly once.
    const archived = (await Games.bySeason(meta.currentSeasonId)).filter((g) => Number(g.week) >= 19);
    expect(archived).toHaveLength(13);
    expect(new Set(archived.map((g) => g.id ?? g.gameId)).size).toBe(13);
    const archivedSb = archived.find((g) => Number(g.week) === 22);
    const archivedSbWinner = Number(archivedSb.homeScore) > Number(archivedSb.awayScore) ? Number(archivedSb.homeId) : Number(archivedSb.awayId);
    expect(archivedSbWinner).toBe(sb.winner);

    // ── 5. Season rollover archives the 17-game records and resets standings ─
    const completedSeasonId = meta.currentSeasonId;
    const rolled = await dispatchWorker(toWorker.SIM_TO_PHASE, { targetPhase: 'preseason' }, { timeoutMs: 900000 });
    expect(rolled.type, JSON.stringify(rolled.payload)?.slice(0, 500)).toBe(toUI.FULL_STATE);
    const nextMeta = cache.getMeta();
    expect(nextMeta.currentSeasonId).not.toBe(completedSeasonId);
    for (const t of cache.getAllTeams()) {
      expect({ team: t.abbr, w: t.wins ?? 0, l: t.losses ?? 0, t: t.ties ?? 0 }).toEqual({ team: t.abbr, w: 0, l: 0, t: 0 });
    }
    const archivedSeason = (nextMeta.leagueHistory ?? []).find((s) => s?.id === completedSeasonId);
    expect(archivedSeason, 'completed season is in leagueHistory').toBeTruthy();
    expect(archivedSeason.standings).toHaveLength(32);
    for (const row of archivedSeason.standings) {
      const snap = week18.rows.find((r) => r.id === row.id);
      expect({ id: row.id, wins: row.wins, losses: row.losses, ties: row.ties ?? 0, pf: row.pf, pa: row.pa })
        .toEqual({ id: snap.id, wins: snap.wins, losses: snap.losses, ties: snap.ties, pf: snap.pointsFor, pa: snap.pointsAgainst });
    }
    expect(Number(archivedSeason.champion?.id)).toBe(sb.winner);
    expect(archivedSeason.champion?.wins).toBe(week18.rows.find((r) => r.id === sb.winner).wins);
  }, 1500000);
});
