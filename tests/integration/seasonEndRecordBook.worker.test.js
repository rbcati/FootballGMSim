/**
 * PR E: Record Book rebuilt at season end (Super Bowl), not only at the
 * post-draft rollover.
 *
 * Through the real worker:
 *  1. Completing the Super Bowl commits a provisional record book keyed by
 *     meta.currentSeasonId (archiveSeason's id) in the SAME meta write as the
 *     phase change to offseason_resign.
 *  2. The provisional path is read-only: no leagueHistory row, no careerStats
 *     line, no accolades, live season stats kept.
 *  3. GET_RECORDS is idempotent and lazily rebuilds a save that lacks the marker.
 *  4. After the post-draft rollover each season is archived once and career
 *     totals equal the provisional ones (not doubled).
 */
import 'fake-indexeddb/auto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { loadWorkerModule, dispatchWorker } from '../../src/testSupport/dynastySoakRunner.js';
import { cache } from '../../src/db/cache.js';
import { DEFAULT_TEAMS } from '../../src/data/default-teams.js';
import { toWorker } from '../../src/worker/protocol.js';

const USER = 4;
const payloadOf = (msg) => (msg?.payload?._jsonPayload ? JSON.parse(msg.payload._jsonPayload) : msg?.payload);
const histRowsFor = (seasonId) => (cache.getMeta().leagueHistory ?? [])
  .filter((row) => String(row?.id ?? row?.seasonId) === String(seasonId));
const accoladeFingerprint = () => cache.getAllPlayers()
  .map((p) => `${p.id}:${JSON.stringify(p.accolades ?? [])}`).sort().join('|');
const careerLinesFor = (seasonId) => cache.getAllPlayers()
  .flatMap((p) => (Array.isArray(p.careerStats) ? p.careerStats : []).filter((l) => String(l?.season) === String(seasonId)).map(() => p.id));
const leaderMap = (book, key) => new Map((book?.careerLeadersV1?.[key] ?? []).map((r) => [String(r.playerId), r.value]));

async function getRecords() {
  return payloadOf(await dispatchWorker(toWorker.GET_RECORDS, {}, { timeoutMs: 120000 }));
}

let seasonId;
let provisionalBook;
let before;

beforeAll(async () => {
  await loadWorkerModule();
  await dispatchWorker(toWorker.INIT);
  const boot = await dispatchWorker(toWorker.NEW_LEAGUE, { teams: DEFAULT_TEAMS, slotKey: 'save_slot_57', options: { year: 2026, rngSeed: 5757, userTeamId: USER, salaryCap: 500 } }, { timeoutMs: 180000 });
  await dispatchWorker(toWorker.LOAD_SAVE, { leagueId: payloadOf(boot).activeLeagueId });
}, 240000);

afterAll(() => { vi.restoreAllMocks(); });

describe.sequential('season-end Record Book (worker)', () => {
  it('Super Bowl completion commits the provisional book atomically with the phase change', async () => {
    await dispatchWorker(toWorker.SIM_TO_PHASE, { targetPhase: 'playoffs' }, { timeoutMs: 600000 });
    expect(cache.getMeta().phase).toBe('playoffs');
    seasonId = cache.getMeta().currentSeasonId;
    expect(seasonId).toBeTruthy();
    before = {
      history: JSON.stringify(cache.getMeta().leagueHistory ?? []),
      accolades: accoladeFingerprint(),
      seasonStatCount: cache.getAllSeasonStats().length,
    };
    expect(before.seasonStatCount).toBeGreaterThan(0);
    expect(cache.getMeta().recordBookSeasonEndRebuiltFor ?? null).not.toBe(seasonId);

    const setMetaSpy = vi.spyOn(cache, 'setMeta');
    await dispatchWorker(toWorker.SIM_TO_PHASE, { targetPhase: 'offseason' }, { timeoutMs: 600000 });
    const calls = setMetaSpy.mock.calls.map(([patch]) => patch ?? {});
    setMetaSpy.mockRestore();

    const markerWrites = calls.filter((patch) => 'recordBookSeasonEndRebuiltFor' in patch);
    expect(markerWrites).toHaveLength(1);
    expect(markerWrites[0]).toMatchObject({ phase: 'offseason_resign', recordBookSeasonEndRebuiltFor: seasonId });
    expect(markerWrites[0].recordBook?.provisionalSeasonId).toBe(seasonId);
    // No meta write before the phase change carried a record book for this season.
    const phaseIdx = calls.findIndex((patch) => patch.phase === 'offseason_resign');
    expect(calls.slice(0, phaseIdx).some((patch) => patch.recordBook?.provisionalSeasonId === seasonId)).toBe(false);
  }, 900000);

  it('the provisional book is populated and the provisional path wrote nothing else', async () => {
    const meta = cache.getMeta();
    expect(meta.phase).toBe('offseason_resign');
    expect(meta.recordBookSeasonEndRebuiltFor).toBe(seasonId);
    provisionalBook = meta.recordBook;
    expect(provisionalBook.provisionalSeasonId).toBe(seasonId);
    expect((provisionalBook.careerLeadersV1?.passingYards ?? []).length).toBeGreaterThan(0);
    expect((provisionalBook.careerLeadersV1?.rushingYards ?? []).length).toBeGreaterThan(0);
    expect(Number(provisionalBook.singleSeasonV1?.passingYards?.value ?? 0)).toBeGreaterThan(0);
    expect(String(provisionalBook.singleSeasonV1?.passingYards?.sourceSeasonId)).toBe(String(seasonId));

    expect(JSON.stringify(meta.leagueHistory ?? [])).toBe(before.history);
    expect(histRowsFor(seasonId)).toHaveLength(0);
    expect(cache.getAllSeasonStats().length).toBe(before.seasonStatCount);
    expect(careerLinesFor(seasonId)).toHaveLength(0);
    expect(accoladeFingerprint()).toBe(before.accolades);
  });

  it('GET_RECORDS is idempotent and lazily rebuilds a save without the marker', async () => {
    const first = await getRecords();
    expect(first.recordBook.provisionalSeasonId).toBe(seasonId);
    const leaders = JSON.stringify(first.recordBook.careerLeadersV1);
    const second = await getRecords();
    expect(JSON.stringify(second.recordBook.careerLeadersV1)).toBe(leaders);

    // A save already in the offseason before this fix: stale book, no marker.
    const { provisionalSeasonId: _p, careerLeadersV1: _c, singleSeasonV1: _s, ...stale } = cache.getMeta().recordBook;
    cache.setMeta({ recordBook: stale, recordBookSeasonEndRebuiltFor: null });
    const lazy = await getRecords();
    expect(lazy.recordBook.provisionalSeasonId).toBe(seasonId);
    expect(JSON.stringify(lazy.recordBook.careerLeadersV1)).toBe(leaders);
    expect(cache.getMeta().recordBookSeasonEndRebuiltFor).toBe(seasonId);
    expect(histRowsFor(seasonId)).toHaveLength(0);
    expect(careerLinesFor(seasonId)).toHaveLength(0);
    expect(accoladeFingerprint()).toBe(before.accolades);
  });

  it('after the post-draft rollover the season is archived once and nothing is doubled', async () => {
    await dispatchWorker(toWorker.SIM_TO_PHASE, { targetPhase: 'preseason' }, { timeoutMs: 900000 });
    const meta = cache.getMeta();
    expect(meta.phase).toBe('preseason');
    expect(meta.currentSeasonId).not.toBe(seasonId);

    expect(histRowsFor(seasonId)).toHaveLength(1);
    const ids = (meta.leagueHistory ?? []).map((row) => String(row?.id ?? row?.seasonId));
    expect(new Set(ids).size).toBe(ids.length);
    expect(meta.recordBook.provisionalSeasonId).toBeUndefined();
    expect(meta.recordBookSeasonEndRebuiltFor ?? null).toBeNull();

    for (const p of cache.getAllPlayers()) {
      const seasons = (Array.isArray(p.careerStats) ? p.careerStats : []).map((l) => String(l?.season));
      expect(new Set(seasons).size, `player ${p.id} careerStats seasons`).toBe(seasons.length);
    }

    // First season of the league: final career totals are exactly the
    // provisional ones for every player on both boards (team may differ after FA).
    for (const key of ['passingYards', 'rushingYards', 'receivingYards']) {
      const prov = leaderMap(provisionalBook, key);
      const fin = leaderMap(meta.recordBook, key);
      const shared = [...fin.keys()].filter((pid) => prov.has(pid));
      expect(shared.length, `${key} overlap`).toBeGreaterThan(0);
      for (const pid of shared) expect(fin.get(pid), `${key} ${pid}`).toBe(prov.get(pid));
    }
    expect(meta.recordBook.singleSeasonV1.passingYards.value).toBe(provisionalBook.singleSeasonV1.passingYards.value);
  }, 1200000);
});
