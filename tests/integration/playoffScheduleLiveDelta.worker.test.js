/**
 * In-session playoff schedule delivery (PR #1809 playtest items 1 and 2).
 *
 * The worker appends each next playoff round to meta.schedule.weeks in place
 * and writes results into the existing rows. The STATE_UPDATE delta compared
 * against the last-sent state, which held the same mutated objects, so it
 * never sent `schedule` after the first round: the "Play this week" dialog
 * showed "???" for Divisional, Conference and Super Bowl opponents, and
 * League > Postseason stayed one round behind until a reload.
 *
 * This replays every message the worker posts through the UI's own merge
 * (applyLeagueDelta) and checks the UI's league after each round, in-session.
 */
import 'fake-indexeddb/auto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadWorkerModule, dispatchWorker } from '../../src/testSupport/dynastySoakRunner.js';
import { cache } from '../../src/db/cache.js';
import { DEFAULT_TEAMS } from '../../src/data/default-teams.js';
import { toWorker, toUI } from '../../src/worker/protocol.js';
import { applyLeagueDelta } from '../../src/worker/serialization.js';
import { resolveUserWeekMatchup } from '../../src/ui/utils/userWeekMatchup.js';

const payloadOf = (msg) => (msg?.payload?._jsonPayload ? JSON.parse(msg.payload._jsonPayload) : msg?.payload);
let ui = null;

/**
 * The UI's league: FULL_STATE replaces it, STATE_UPDATE deltas merge into it.
 * Every message is structured-cloned exactly as postMessage does, so the UI
 * never shares objects with the worker's cache (in-process it otherwise would,
 * and in-place worker mutations would leak into the "UI" and hide the bug).
 */
function receive(msg) {
  if (msg?.type === toUI.FULL_STATE) ui = structuredClone(payloadOf(msg));
  else if (msg?.type === toUI.STATE_UPDATE) {
    const merged = applyLeagueDelta(ui ?? {}, structuredClone(payloadOf(msg)));
    if (!merged?._requiresFullState) ui = merged;
  }
}

beforeAll(async () => {
  // Lite batch sim for the regular season only; the playoff rounds below are
  // played one ADVANCE_WEEK at a time through the normal path.
  globalThis.__FOOTBALL_GM_LITE_BATCH_SIM__ = true;
  await loadWorkerModule();
  globalThis.__dynastySoakBroadcast = receive;
  await dispatchWorker(toWorker.INIT);
}, 60000);

afterAll(() => {
  delete globalThis.__dynastySoakBroadcast;
  delete globalThis.__FOOTBALL_GM_LITE_BATCH_SIM__;
});

const authoritativeWeek = (week) => (cache.getMeta().schedule?.weeks ?? []).find((w) => w.week === week);
const uiWeek = (week) => (ui?.schedule?.weeks ?? []).find((w) => Number(w.week) === week);

function expectUiShowsRound(week) {
  const games = authoritativeWeek(week)?.games ?? [];
  expect(games.length, `round ${week} exists in the worker`).toBeGreaterThan(0);
  expect(Number(ui.week)).toBe(week);
  // "Play this week": every participant's dialog names the real opponent.
  for (const game of games) {
    for (const [user, opp] of [[game.home, game.away], [game.away, game.home]]) {
      const { opponent } = resolveUserWeekMatchup({ ...ui, userTeamId: Number(user) });
      expect(opponent?.id, `week ${week}: team ${user}'s dialog opponent`).toBe(Number(opp));
    }
  }
}

describe('playoff schedule reaches the UI every round without a reload', () => {
  it('Wild Card, Divisional, Conference and Super Bowl matchups and results', async () => {
    const boot = await dispatchWorker(toWorker.NEW_LEAGUE, { teams: DEFAULT_TEAMS, slotKey: 'save_slot_3', options: { year: 2026, rngSeed: 1919, userTeamId: 0, salaryCap: 500 } }, { timeoutMs: 180000 });
    receive(await dispatchWorker(toWorker.LOAD_SAVE, { leagueId: payloadOf(boot).activeLeagueId }));
    receive(await dispatchWorker(toWorker.SIM_TO_PHASE, { targetPhase: 'playoffs' }, { timeoutMs: 900000 }));
    expect(cache.getMeta()).toMatchObject({ phase: 'playoffs', currentWeek: 19 });

    for (const week of [19, 20, 21, 22]) {
      expectUiShowsRound(week);
      receive(await dispatchWorker(toWorker.ADVANCE_WEEK, { skipUserGame: true }, { timeoutMs: 300000 }));
      // League > Postseason: the finished round shows its final scores in-session...
      const finished = uiWeek(week)?.games ?? [];
      expect(finished.map((g) => [Number(g.home), Number(g.away), g.played, g.homeScore, g.awayScore]))
        .toEqual(authoritativeWeek(week).games.map((g) => [Number(g.home), Number(g.away), true, g.homeScore, g.awayScore]));
      // ...and the next round's matchups immediately.
      if (week < 22) {
        expect(uiWeek(week + 1)?.games?.map((g) => [Number(g.home), Number(g.away)]), `round ${week + 1} in the UI right after advancing`)
          .toEqual(authoritativeWeek(week + 1).games.map((g) => [Number(g.home), Number(g.away)]));
      }
    }
    expect(cache.getMeta().phase).toBe('offseason_resign');
  }, 1500000);
});
