/**
 * PR L2b (11c): loading or importing a save must not change the next week.
 *
 * Sim prep reads a team's stored offenseRating/defenseRating, then its ovr. A
 * load used to store all of them from the current roster, so a reloaded league
 * prepared its games from different inputs than one that was never closed.
 *
 * One league is played for three weeks without a reload and saved. Week 4 is then
 * played three ways from that save: on in the open session, after a load, and
 * from an imported copy. Every box score and the standings must match exactly.
 *
 * Known and not covered by this rule: the weekly development limiter breaks ties
 * by player order, and a league keeps creation order until its first load, when
 * it takes the database's id order. That first load can move a few players'
 * development by a point. Once the order has settled, whole weeks match, players
 * included, which the last parity test checks.
 */
import 'fake-indexeddb/auto';
import { beforeAll, describe, expect, it } from 'vitest';
import { cache } from '../../src/db/cache.js';
import { openDB } from '../../src/db/index.js';
import { Utils } from '../../src/core/utils.js';
import { DEFAULT_TEAMS } from '../../src/data/default-teams.js';
import { dispatchWorker, loadWorkerModule } from '../../src/testSupport/dynastySoakRunner.js';
import { toUI, toWorker } from '../../src/worker/protocol.js';

const STORED_KEYS = ['offenseRating', 'defenseRating', 'offRating', 'defRating', 'offOvr', 'defOvr', 'ovr'];
const payloadOf = (msg) => (msg?.payload?._jsonPayload ? JSON.parse(msg.payload._jsonPayload) : msg?.payload);
const send = async (type, payload = {}) => {
  const reply = await dispatchWorker(type, payload, { timeoutMs: 120_000 });
  expect(reply.type, JSON.stringify(reply.payload ?? null).slice(0, 300)).not.toBe(toUI.ERROR);
  return payloadOf(reply);
};

/** dispatchWorker does not wait for SAVE_IMPORT_RESULT replies, so this one is sent directly. */
const importSave = (snapshot) => new Promise((resolve, reject) => {
  const post = globalThis.self.postMessage;
  globalThis.self.postMessage = (msg, ...rest) => {
    if ([toUI.SAVE_IMPORT_RESULT, toUI.ERROR].includes(msg?.type)) {
      globalThis.self.postMessage = post;
      if (msg.type === toUI.ERROR) reject(new Error(payloadOf(msg)?.message)); else resolve(payloadOf(msg).leagueId);
    }
    return post.call(globalThis.self, msg, ...rest);
  };
  globalThis.self.onmessage({ data: { type: toWorker.IMPORT_SAVE, payload: { data: { snapshot }, saveName: 'Imported copy' } } });
});

const storedRatings = () => cache.getAllTeams().map((team) => [
  team.id, Object.fromEntries(STORED_KEYS.filter((key) => key in team).map((key) => [key, team[key]])),
]);

async function readDb() {
  const db = await openDB();
  const names = [...db.objectStoreNames];
  const rows = await Promise.all(names.map((name) => new Promise((resolve, reject) => {
    const request = db.transaction(name, 'readonly').objectStore(name).getAll();
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  })));
  return Object.fromEntries(names.map((name, index) => [name, rows[index]]));
}
async function writeDb(snapshot) {
  const db = await openDB();
  await new Promise((resolve, reject) => {
    const tx = db.transaction(Object.keys(snapshot), 'readwrite');
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error);
    for (const [name, rows] of Object.entries(snapshot)) {
      tx.objectStore(name).clear();
      for (const row of rows) tx.objectStore(name).put(row);
    }
  });
}

/** Play one week from a fixed stream: every box score, then the league it leaves. */
async function playWeek(seed) {
  Utils.setSeed(seed);
  const { week, results } = await send(toWorker.ADVANCE_WEEK, { skipUserGame: true });
  expect(results.length).toBeGreaterThan(12);
  return structuredClone({
    games: {
      week,
      results,
      records: cache.getAllTeams().map(({ id, wins, losses, ties, ptsFor, ptsAgainst }) => ({ id, wins, losses, ties, ptsFor, ptsAgainst })),
    },
    players: Object.fromEntries(cache.getAllPlayers().map(({ id, teamId, ovr, injuryWeeksRemaining }) => [id, { teamId, ovr, injuryWeeksRemaining }])),
  });
}

describe.sequential('PR L2b reload parity', { timeout: 180_000 }, () => {
  let leagueId;
  let saved;
  let ratingsAtSave;
  let uninterrupted;

  beforeAll(async () => {
    await loadWorkerModule();
    await send(toWorker.INIT);
    const boot = await send(toWorker.NEW_LEAGUE, {
      teams: DEFAULT_TEAMS, slotKey: 'save_slot_1', options: { year: 2026, rngSeed: 1851, userTeamId: 0, salaryCap: 500 },
    });
    leagueId = boot.activeLeagueId;
    // makeLeague draws globalSeed from Math.random.
    cache.setMeta({ phase: 'regular', globalSeed: 20260101 });
    for (const week of [1, 2, 3]) await playWeek(week);
    await send(toWorker.SAVE_NOW);
    saved = structuredClone(await readDb());
    ratingsAtSave = storedRatings();
    uninterrupted = await playWeek(4);
  }, 240_000);

  it('never stores unit ratings on a team in an open session', () => {
    expect(uninterrupted.games.week).toBe(4);
    expect(ratingsAtSave).toHaveLength(32);
    for (const [, ratings] of ratingsAtSave) expect(Object.keys(ratings)).toEqual(['ovr']);
  });

  it('plays the same Week 4 after a reload', async () => {
    await writeDb(saved);
    await send(toWorker.LOAD_SAVE, { leagueId });
    expect(storedRatings()).toEqual(ratingsAtSave);
    expect((await playWeek(4)).games).toEqual(uninterrupted.games);
  });

  it('plays the same Week 4 from an imported copy', async () => {
    await importSave(saved);
    expect(storedRatings()).toEqual(ratingsAtSave);
    expect((await playWeek(4)).games).toEqual(uninterrupted.games);
  });

  it('plays whole weeks the same, players included, however often it is reloaded', async () => {
    const weeks = [4, 5, 6];
    const play = async ({ reloadEachWeek }) => {
      const id = await importSave(saved);
      await send(toWorker.LOAD_SAVE, { leagueId: id });
      const played = [];
      for (const week of weeks) {
        played.push(await playWeek(week));
        if (!reloadEachWeek) continue;
        const before = storedRatings();
        await send(toWorker.SAVE_NOW);
        await send(toWorker.LOAD_SAVE, { leagueId: id });
        expect(storedRatings()).toEqual(before);
      }
      return played;
    };
    expect(await play({ reloadEachWeek: true })).toEqual(await play({ reloadEachWeek: false }));
  });

  it('leaves ratings an older save already stored as they were', async () => {
    const stale = { offenseRating: 41, defenseRating: 42, offRating: 41, defRating: 42, offOvr: 41, defOvr: 42, ovr: 43 };
    const id = await importSave(saved);
    cache.updateTeam(0, stale);
    await send(toWorker.SAVE_NOW);
    await send(toWorker.LOAD_SAVE, { leagueId: id });
    expect(Object.fromEntries(storedRatings())[0]).toEqual(stale);
  });
});
