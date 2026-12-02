/**
 * A failed START_DRAFT never lets the season roll over (PR #1809 playtest
 * item 3).
 *
 * Measured: START_DRAFT builds a 352-prospect class and the 224-pick table in
 * ~3.2s in Node on a fast machine; the UI's 20s request timeout also counts
 * time queued behind other worker jobs, so a slow device can time out while
 * the worker still finishes. The UI now allows 120s and drops a stale timeout
 * banner once the draft is shown to have started.
 *
 * Here the draft class build itself is forced to throw inside Sim to Season:
 * the draft stage and the rollover must fail loudly and roll back (the saved
 * franchise unchanged, still in the draft, no half-built class), and a retry
 * after the fault clears must complete the full draft and the rollover.
 */
import 'fake-indexeddb/auto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/core/player.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    generateDraftClass: (...args) => {
      if (globalThis.__FAIL_DRAFT_CLASS__) throw new Error('injected START_DRAFT failure');
      return actual.generateDraftClass(...args);
    },
  };
});

import { loadWorkerModule, dispatchWorker } from '../../src/testSupport/dynastySoakRunner.js';
import { cache } from '../../src/db/cache.js';
import { DraftPicks, Meta, Players, Teams, Transactions } from '../../src/db/index.js';
import { DEFAULT_TEAMS } from '../../src/data/default-teams.js';
import { toWorker, toUI } from '../../src/worker/protocol.js';

const USER = 0;
const payloadOf = (msg) => (msg?.payload?._jsonPayload ? JSON.parse(msg.payload._jsonPayload) : msg?.payload);
const errors = [];

beforeAll(async () => {
  globalThis.__FOOTBALL_GM_LITE_BATCH_SIM__ = true;
  await loadWorkerModule();
  globalThis.__dynastySoakBroadcast = (msg) => { if (msg?.type === toUI.ERROR) errors.push(String(msg.payload?.message ?? '')); };
  await dispatchWorker(toWorker.INIT);
  const boot = await dispatchWorker(toWorker.NEW_LEAGUE, { teams: DEFAULT_TEAMS, slotKey: 'save_slot_8', options: { year: 2026, rngSeed: 6060, userTeamId: USER, salaryCap: 500 } }, { timeoutMs: 180000 });
  await dispatchWorker(toWorker.LOAD_SAVE, { leagueId: payloadOf(boot).activeLeagueId });
}, 240000);

afterAll(() => {
  delete globalThis.__FAIL_DRAFT_CLASS__;
  delete globalThis.__dynastySoakBroadcast;
});

async function persisted() {
  const players = await Players.loadAll();
  const meta = await Meta.load();
  return JSON.parse(JSON.stringify({
    phase: meta?.phase,
    year: meta?.year,
    draftState: meta?.draftState ?? null,
    teams: (await Teams.loadAll()).map((t) => [t.id, t.capUsed]).sort((a, b) => a[0] - b[0]),
    rosters: players.filter((p) => p.teamId != null).map((p) => [String(p.id), p.teamId, p.status, p.contract?.years]).sort(),
    prospects: players.filter((p) => p.status === 'draft_eligible').length,
    draftPicks: (await DraftPicks.loadAll()).map((d) => [d.id, d.currentOwner ?? d.teamId]).sort(),
    draftRows: (await Transactions.loadRecent(8000)).filter((t) => String(t.type).toUpperCase() === 'DRAFT').length,
  }));
}

describe('START_DRAFT failure inside Sim to Season', () => {
  it('fails loudly with the save unchanged, then completes on retry', async () => {
    cache.setMeta({ phase: 'offseason_resign' });
    await dispatchWorker(toWorker.ADVANCE_OFFSEASON, {}, { timeoutMs: 180000 });
    const year = cache.getMeta().year;

    globalThis.__FAIL_DRAFT_CLASS__ = true;
    errors.length = 0;
    await dispatchWorker(toWorker.SIM_TO_PHASE, { targetPhase: 'preseason' }, { timeoutMs: 900000 });
    // Free agency and the combine are done; the draft stage itself rolled back.
    expect(cache.getMeta()).toMatchObject({ phase: 'draft', year });
    expect(errors.some((m) => /injected START_DRAFT failure/.test(m))).toBe(true);
    await dispatchWorker(toWorker.SAVE_NOW);
    const before = await persisted();
    expect(before).toMatchObject({ phase: 'draft', year, draftState: null, prospects: 0, draftRows: 0 });

    // Retrying while the fault persists changes nothing on disk.
    errors.length = 0;
    await dispatchWorker(toWorker.SIM_TO_PHASE, { targetPhase: 'preseason' }, { timeoutMs: 900000 });
    expect(errors.some((m) => /injected START_DRAFT failure/.test(m))).toBe(true);
    expect(cache.getMeta()).toMatchObject({ phase: 'draft', year });
    await dispatchWorker(toWorker.SAVE_NOW);
    expect(await persisted()).toEqual(before);

    // The fault clears: the same retry completes the draft and the rollover.
    globalThis.__FAIL_DRAFT_CLASS__ = false;
    const done = await dispatchWorker(toWorker.SIM_TO_PHASE, { targetPhase: 'preseason' }, { timeoutMs: 900000 });
    expect(done.type).toBe(toUI.FULL_STATE);
    expect(cache.getMeta()).toMatchObject({ phase: 'preseason', year: year + 1 });
    const after = await persisted();
    expect(after.draftRows).toBe(224);
    for (const team of cache.getAllTeams()) {
      expect(cache.getPlayersByTeam(team.id).length, team.abbr).toBeGreaterThanOrEqual(53);
    }
  }, 1500000);
});
