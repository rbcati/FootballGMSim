/**
 * PR F — draft class lifecycle: free agency close → combine → START_DRAFT.
 *
 * The class used to be generated only by START_DRAFT, so when free agency
 * closed the combine found zero prospects, skipped straight to the draft and
 * never produced combine metrics. ensureDraftClassGenerated now builds the
 * class when the combine opens, with START_DRAFT's own sizing (one prospect per
 * pick slot + 4 undrafted per team), and START_DRAFT reuses it: zero
 * duplicates. START_DRAFT also refreshes the league view so draftStarted is
 * true as soon as the Draft Room opens.
 */
import 'fake-indexeddb/auto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadWorkerModule, dispatchWorker } from '../../src/testSupport/dynastySoakRunner.js';
import { cache } from '../../src/db/cache.js';
import { DEFAULT_TEAMS } from '../../src/data/default-teams.js';
import { toWorker, toUI } from '../../src/worker/protocol.js';

const USER = 0;
const UNDRAFTED_PER_TEAM = 4;
const payloadOf = (msg) => (msg?.payload?._jsonPayload ? JSON.parse(msg.payload._jsonPayload) : msg?.payload);
const broadcasts = [];

/** Send a message whose reply is posted without the request id; wait for it. */
function sendAndAwaitBroadcast(type, payload, isDone, timeoutMs = 600000) {
  return new Promise((resolve, reject) => {
    const start = broadcasts.length;
    const timer = setTimeout(() => { clearInterval(poll); reject(new Error(`Timeout waiting after ${type}`)); }, timeoutMs);
    const poll = setInterval(() => {
      const hit = broadcasts.slice(start).find(isDone);
      if (hit) { clearInterval(poll); clearTimeout(timer); resolve(hit); }
    }, 20);
    globalThis.self.onmessage({ data: { type, payload, id: `unawaited-${type}-${Date.now()}` } });
  });
}

const prospectsInPool = () => cache.getAllPlayers().filter((p) => p.status === 'draft_eligible');

async function bootAtFreeAgencyLastDay(slotKey, rngSeed) {
  const boot = await dispatchWorker(toWorker.NEW_LEAGUE, { teams: DEFAULT_TEAMS, slotKey, options: { year: 2026, rngSeed, userTeamId: USER, salaryCap: 500 } }, { timeoutMs: 180000 });
  await dispatchWorker(toWorker.LOAD_SAVE, { leagueId: payloadOf(boot).activeLeagueId });
  cache.setMeta({ phase: 'offseason_resign' });
  await dispatchWorker(toWorker.ADVANCE_OFFSEASON, {}, { timeoutMs: 600000 });
  const meta = cache.getMeta();
  expect(meta.phase).toBe('free_agency');
  expect(prospectsInPool()).toHaveLength(0);
  // Jump to the final free agency day; the real day handler then closes FA.
  cache.setMeta({ freeAgencyState: { ...meta.freeAgencyState, day: meta.freeAgencyState.maxDays } });
}

async function closeFreeAgency() {
  await sendAndAwaitBroadcast(
    toWorker.ADVANCE_FREE_AGENCY_DAY,
    {},
    (msg) => msg.type === toUI.OFFSEASON_PHASE && payloadOf(msg)?.phase === 'draft_combine',
  );
  // Let the handler finish its trailing view refresh.
  await new Promise((resolve) => setTimeout(resolve, 250));
}

describe.sequential('draft class lifecycle: FA close → combine → START_DRAFT', () => {
  beforeAll(async () => {
    globalThis.__FOOTBALL_GM_LITE_BATCH_SIM__ = true;
    await loadWorkerModule();
    globalThis.__dynastySoakBroadcast = (msg) => broadcasts.push(msg);
    await dispatchWorker(toWorker.INIT);
  }, 240000);

  afterAll(() => {
    delete globalThis.__dynastySoakBroadcast;
  });

  it('generates the class with combine metrics at FA close and START_DRAFT reuses it (no duplicates)', async () => {
    await bootAtFreeAgencyLastDay('save_slot_10', 7311);
    await closeFreeAgency();

    const combineMeta = cache.getMeta();
    expect(combineMeta.phase).toBe('draft_combine');
    expect(combineMeta.combineProspectsReady).toBe(true);
    const combineClass = prospectsInPool();
    expect(combineClass.length).toBeGreaterThan(0);
    expect(combineClass.every((p) => p.combineMetrics && typeof p.combineMetrics === 'object')).toBe(true);
    expect(combineClass.every((p) => p.teamId == null && p.trueOvr === p.ovr)).toBe(true);
    const combineIds = combineClass.map((p) => String(p.id)).sort();
    expect(new Set(combineIds).size).toBe(combineIds.length);

    await sendAndAwaitBroadcast(toWorker.ADVANCE_COMBINE_WEEK, {}, (msg) => msg.type === toUI.OFFSEASON_PHASE && payloadOf(msg)?.phase === 'draft');
    expect(cache.getMeta().phase).toBe('draft');

    const broadcastMark = broadcasts.length;
    const started = await dispatchWorker(toWorker.START_DRAFT, {}, { timeoutMs: 300000 });
    expect(started.type).toBe(toUI.DRAFT_STATE);
    const draftState = cache.getMeta().draftState;
    expect(draftState?.picks?.length).toBeGreaterThan(0);

    // Exact START_DRAFT sizing: one prospect per pick slot + 4 undrafted per team.
    const expectedClassSize = draftState.picks.length + UNDRAFTED_PER_TEAM * cache.getAllTeams().length;
    expect(combineClass).toHaveLength(expectedClassSize);

    // START_DRAFT reused the combine class: same ids, none added, none duplicated.
    const draftIds = prospectsInPool().map((p) => String(p.id)).sort();
    expect(draftIds).toEqual(combineIds);
    expect(prospectsInPool().every((p) => p.combineMetrics)).toBe(true);

    // The league view says draftStarted as soon as the draft starts.
    const stateUpdates = broadcasts.slice(broadcastMark).filter((m) => m.type === toUI.STATE_UPDATE);
    expect(stateUpdates.some((m) => payloadOf(m)?.draftStarted === true)).toBe(true);

    // START_DRAFT stays idempotent: a second call adds nothing.
    await dispatchWorker(toWorker.START_DRAFT, {}, { timeoutMs: 300000 });
    expect(prospectsInPool().map((p) => String(p.id)).sort()).toEqual(combineIds);
  }, 1800000);

  it('tops up a short class at START_DRAFT with fresh ids, keeping every existing prospect', async () => {
    await bootAtFreeAgencyLastDay('save_slot_11', 9127);
    await closeFreeAgency();
    const full = prospectsInPool();
    // A short class (e.g. a legacy save whose class was auto-built with fewer rounds).
    const removed = full.slice(0, 100);
    for (const p of removed) cache.removePlayer(p.id);
    const kept = prospectsInPool().map((p) => String(p.id));

    await sendAndAwaitBroadcast(toWorker.ADVANCE_COMBINE_WEEK, {}, (msg) => msg.type === toUI.OFFSEASON_PHASE && payloadOf(msg)?.phase === 'draft');
    await dispatchWorker(toWorker.START_DRAFT, {}, { timeoutMs: 300000 });
    const draftState = cache.getMeta().draftState;
    const expectedClassSize = draftState.picks.length + UNDRAFTED_PER_TEAM * cache.getAllTeams().length;
    const pool = prospectsInPool().map((p) => String(p.id));
    expect(pool).toHaveLength(expectedClassSize);
    expect(new Set(pool).size).toBe(pool.length);
    for (const id of kept) expect(pool).toContain(id);
    for (const p of removed) expect(pool).not.toContain(String(p.id));
  }, 1800000);
});
