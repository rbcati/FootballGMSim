/**
 * PR C — rolling three-season draft-pick horizon through the real worker.
 *
 *  1. NEW_LEAGUE → draft → season rollover: league year Y+1 holds a full
 *     regular set for {Y+1, Y+2, Y+3} (224 per season), a traded future pick
 *     keeps its holder / currentOwner / originalOwner, and the spent year-Y
 *     picks are untradable.
 *  2. A second START_NEW_SEASON (refused) and a reload create nothing.
 *  3. A Sim to Season Cancel after the horizon was staged leaves every pick id
 *     and owner exactly as before the rollover.
 *  4. LOAD_SAVE of a legacy save at year S+5 (only the creation seasons ever
 *     generated) backfills the horizon and keeps traded, compensatory,
 *     `year`-only and ambiguous records untouched.
 */
import 'fake-indexeddb/auto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { loadWorkerModule, dispatchWorker } from '../../src/testSupport/dynastySoakRunner.js';
import { cache } from '../../src/db/cache.js';
import { DEFAULT_TEAMS } from '../../src/data/default-teams.js';
import { toWorker, toUI } from '../../src/worker/protocol.js';
import { buildPickTradabilityContext, getPickTradability } from '../../src/core/draft/pickTradability.js';
import { validatePickOwnership } from '../../src/core/trades/draftPickIntegrity.js';
import { isCompensatoryPick } from '../../src/core/draft/draftPickInventory.js';

const USER = 0;
const TEAMS = 32;
const ROUNDS = 7;
const payloadOf = (msg) => (msg?.payload?._jsonPayload ? JSON.parse(msg.payload._jsonPayload) : msg?.payload);
const send = (type, payload = {}) => globalThis.self.onmessage({ data: { type, payload } });

/** Every pick record with its holder. */
function inventory() {
  return cache.getAllTeams().flatMap((t) => (t.picks ?? []).map((p) => ({ ...p, holder: t.id })));
}
/** Identity + ownership fingerprint of the whole inventory, order-independent. */
function fingerprint() {
  return inventory()
    .map((p) => `${p.id}|${p.holder}|${p.currentOwner}|${p.originalOwner ?? p.originalTeamId ?? ''}|${p.season ?? ''}|${p.year ?? ''}|${p.round}|${isCompensatoryPick(p) ? 'C' : 'R'}`)
    .sort();
}
function regularBySeason(season) {
  return inventory().filter((p) => Number(p.season ?? p.year) === season && !isCompensatoryPick(p));
}
function expectFullRegularSeason(season) {
  const rows = regularBySeason(season);
  expect(rows, `season ${season} regular picks`).toHaveLength(TEAMS * ROUNDS);
  for (let teamId = 0; teamId < TEAMS; teamId++) {
    const own = rows.filter((p) => Number(p.originalOwner) === teamId).map((p) => p.round).sort((a, b) => a - b);
    expect(own, `season ${season} team ${teamId} original picks`).toEqual([1, 2, 3, 4, 5, 6, 7]);
  }
}
function expectNoDuplicateIds() {
  const ids = inventory().map((p) => String(p.id));
  expect(new Set(ids).size).toBe(ids.length);
}

async function boot(slotKey, rngSeed, year = 2026) {
  const msg = await dispatchWorker(toWorker.NEW_LEAGUE, { teams: DEFAULT_TEAMS, slotKey, options: { year, rngSeed, userTeamId: USER, salaryCap: 500 } }, { timeoutMs: 180000 });
  const leagueId = payloadOf(msg).activeLeagueId;
  await dispatchWorker(toWorker.LOAD_SAVE, { leagueId });
  return leagueId;
}

async function simToSeason(onMessage = null) {
  globalThis.__dynastySoakBroadcast = onMessage ? (msg) => onMessage(msg.type, payloadOf(msg) ?? {}) : null;
  try {
    return await dispatchWorker(toWorker.SIM_TO_PHASE, { targetPhase: 'preseason' }, { timeoutMs: 600000 });
  } finally {
    globalThis.__dynastySoakBroadcast = null;
  }
}

beforeAll(async () => {
  await loadWorkerModule();
  await dispatchWorker(toWorker.INIT);
}, 120000);

afterEach(() => {
  globalThis.__dynastySoakBroadcast = null;
  vi.restoreAllMocks();
});

afterAll(() => { delete globalThis.__dynastySoakBroadcast; });

describe.sequential('rolling draft-pick horizon (worker)', () => {
  let leagueId;
  let traded;

  it('a new league holds {Y, Y+1, Y+2}; the draft + rollover rolls it to {Y+1, Y+2, Y+3}', async () => {
    leagueId = await boot('save_slot_41', 4141);
    expect(cache.getMeta().year).toBe(2026);
    for (const season of [2026, 2027, 2028]) expectFullRegularSeason(season);
    expect(regularBySeason(2029)).toHaveLength(0);

    // Trade a future pick through the real ownership path (commissioner move = transferPickOwnership).
    const record = cache.getTeam(5).picks.find((p) => Number(p.season) === 2028 && p.round === 1);
    traded = { id: String(record.id), originalOwner: 5, to: 9 };
    cache.setMeta({ commissionerMode: true });
    await dispatchWorker(toWorker.APPLY_COMMISSIONER_ACTIONS, { actions: [{ entityType: 'draftPick', entityId: record.id, value: 9 }] });
    expect(cache.getTeam(9).picks.some((p) => String(p.id) === traded.id)).toBe(true);

    cache.setMeta({ phase: 'draft', draftState: null });
    await dispatchWorker(toWorker.START_DRAFT, {}, { timeoutMs: 180000 });
    await simToSeason();
    const meta = cache.getMeta();
    expect(meta).toMatchObject({ year: 2027, phase: 'preseason' });

    for (const season of [2027, 2028, 2029]) expectFullRegularSeason(season);
    expect(regularBySeason(2030)).toHaveLength(0);
    expectNoDuplicateIds();
    expect(validatePickOwnership({ teams: cache.getAllTeams() }).errors).toEqual([]);

    const holders = inventory().filter((p) => String(p.id) === traded.id);
    expect(holders).toHaveLength(1);
    expect(holders[0]).toMatchObject({ holder: 9, currentOwner: 9, originalOwner: 5 });

    // Right after rollover: the active window {Y, Y+1, Y+2} is fully tradable; last year's draft is spent.
    const ctx = buildPickTradabilityContext(meta);
    const windowPicks = inventory().filter((p) => [2027, 2028, 2029].includes(Number(p.season)) && !isCompensatoryPick(p));
    expect(windowPicks).toHaveLength(3 * TEAMS * ROUNDS);
    expect(windowPicks.every((p) => getPickTradability(p, ctx).tradable)).toBe(true);
    const spent = inventory().filter((p) => Number(p.season) === 2026);
    expect(spent.length).toBeGreaterThanOrEqual(TEAMS * ROUNDS);
    expect(spent.every((p) => getPickTradability(p, ctx).reason === 'past_season')).toBe(true);

    // The view state the UI reads carries the same verdicts.
    const view = payloadOf(await dispatchWorker(toWorker.REQUEST_FULL_STATE));
    const viewTeam = view.teams.find((t) => Number(t.id) === USER);
    const viewTradable = viewTeam.picks.filter((p) => p.tradable && !p.isCompensatory);
    expect(viewTradable).toHaveLength(3 * ROUNDS);
    expect(viewTeam.picks.filter((p) => Number(p.season) === 2026).every((p) => p.tradable === false && p.untradableReason === 'past_season')).toBe(true);
  }, 900000);

  it('a second START_NEW_SEASON and a reload create no picks', async () => {
    const before = fingerprint();
    await expect(dispatchWorker(toWorker.START_NEW_SEASON)).rejects.toThrow(/Cannot start new season/);
    expect(fingerprint()).toEqual(before);

    await dispatchWorker(toWorker.SAVE_NOW);
    await dispatchWorker(toWorker.LOAD_SAVE, { leagueId });
    expect(fingerprint()).toEqual(before);
    await dispatchWorker(toWorker.SAVE_NOW);
    await dispatchWorker(toWorker.LOAD_SAVE, { leagueId });
    expect(fingerprint()).toEqual(before);
  }, 300000);

  it('a cancelled rollover leaves every pick id and owner identical', async () => {
    await boot('save_slot_42', 4242);
    // An ambiguous record in the season the rollover adds (2029 round 7, no
    // original team): the horizon reports it, which marks the moment the
    // rollover has staged its new picks. The Cancel lands right then.
    cache.updateTeam(3, { picks: [...cache.getTeam(3).picks, { id: 'orphan-2029-r7', season: 2029, round: 7, currentOwner: 3 }] });
    cache.setMeta({ phase: 'draft', draftState: null });
    await dispatchWorker(toWorker.START_DRAFT, {}, { timeoutMs: 180000 });

    let beforeRollover = null;
    let stagedRegular2029 = null;
    let cancelled = false;
    const realWarn = console.warn;
    vi.spyOn(console, 'warn').mockImplementation((...args) => {
      if (!cancelled && String(args[0]).includes('Draft pick horizon (season_rollover)')) {
        stagedRegular2029 = regularBySeason(2029).length;
        cancelled = true;
        send(toWorker.CANCEL_SIM_TO_PHASE);
      }
      return realWarn.apply(console, args);
    });
    await simToSeason((type, payload) => {
      if (type === toUI.SIM_BATCH_PROGRESS && payload.stage === 'season_rollover' && beforeRollover == null) beforeRollover = fingerprint();
    });

    expect(beforeRollover, 'reached the rollover').not.toBeNull();
    expect(cancelled, 'cancelled after the horizon was staged').toBe(true);
    expect(stagedRegular2029, 'rounds 1-6 of 2029 were staged before the cancel').toBe(1 + 6 * TEAMS);
    const meta = cache.getMeta();
    expect(meta).toMatchObject({ year: 2026, phase: 'draft' });
    expect(fingerprint()).toEqual(beforeRollover);
    expect(regularBySeason(2029).map((p) => p.id)).toEqual(['orphan-2029-r7']);

    // Resuming rolls over for real: 2029 rounds 1-6 created, the ambiguous round 7 left alone.
    vi.restoreAllMocks();
    await simToSeason();
    expect(cache.getMeta()).toMatchObject({ year: 2027, phase: 'preseason' });
    const rows2029 = regularBySeason(2029);
    expect(rows2029.filter((p) => p.round < 7)).toHaveLength(6 * TEAMS);
    expect(rows2029.filter((p) => p.round === 7).map((p) => p.id)).toEqual(['orphan-2029-r7']);
    expectNoDuplicateIds();
  }, 900000);

  it('LOAD_SAVE backfills a legacy save at year S+5 and keeps existing assets intact', async () => {
    const legacyId = await boot('save_slot_43', 4343);
    // Legacy shape: only the creation seasons 2026-2028 were ever generated
    // and the league has since reached 2031 (regular season).
    const t = (id) => cache.getTeam(id);
    const tradedSpent = t(5).picks.find((p) => Number(p.season) === 2027 && p.round === 1);
    cache.updateTeam(5, { picks: t(5).picks.filter((p) => p !== tradedSpent) });
    cache.updateTeam(9, { picks: [...t(9).picks, { ...tradedSpent, currentOwner: 9 }] });
    const legacyYearOnly = t(2).picks.find((p) => Number(p.season) === 2026 && p.round === 1);
    const { season: _drop, ...yearOnly } = legacyYearOnly;
    cache.updateTeam(2, { picks: t(2).picks.map((p) => (p === legacyYearOnly ? { ...yearOnly, year: 2026 } : p)) });
    cache.updateTeam(4, { picks: [...t(4).picks, { id: 'comp-2031-r3-t4', season: 2031, round: 3, originalOwner: 4, currentOwner: 4, isCompensatory: true, compensatoryForName: 'Legacy FA' }] });
    cache.updateTeam(7, { picks: [...t(7).picks, { id: 'orphan-2033-r6', season: 2033, round: 6, currentOwner: 7 }] });
    cache.setMeta({ year: 2031, phase: 'regular', draftState: null });
    await dispatchWorker(toWorker.SAVE_NOW);
    const before = fingerprint();
    for (const season of [2029, 2030, 2031, 2032]) expect(regularBySeason(season)).toHaveLength(0);

    await dispatchWorker(toWorker.LOAD_SAVE, { leagueId: legacyId });
    expect(cache.getMeta().year).toBe(2031);
    const after = fingerprint();
    // Every pre-existing record survives byte-for-byte (ids, holders, owners, season/year fields).
    expect(after).toEqual(expect.arrayContaining(before));
    for (const season of [2031, 2032]) expectFullRegularSeason(season);
    const rows2033 = regularBySeason(2033);
    expect(rows2033.filter((p) => p.round !== 6)).toHaveLength(6 * TEAMS);
    expect(rows2033.filter((p) => p.round === 6).map((p) => p.id)).toEqual(['orphan-2033-r6']);
    // Seasons outside the window (2029, 2030 — drafts that already happened) are never invented.
    expect(regularBySeason(2029)).toHaveLength(0);
    expect(regularBySeason(2030)).toHaveLength(0);
    expect(after.length - before.length).toBe(2 * TEAMS * ROUNDS + 6 * TEAMS);
    expect(inventory().find((p) => p.id === tradedSpent.id)).toMatchObject({ holder: 9, currentOwner: 9, originalOwner: 5 });
    expect(inventory().find((p) => p.id === 'comp-2031-r3-t4')).toMatchObject({ holder: 4, isCompensatory: true });
    const legacy = inventory().find((p) => p.id === legacyYearOnly.id);
    expect(legacy.year).toBe(2026);
    expect(legacy.season).toBeUndefined();
    expectNoDuplicateIds();

    const ctx = buildPickTradabilityContext(cache.getMeta());
    expect(regularBySeason(2031).every((p) => getPickTradability(p, ctx).tradable)).toBe(true);
    expect(getPickTradability(inventory().find((p) => p.id === tradedSpent.id), ctx).reason).toBe('past_season');

    // The backfill persists, and a further reload is a no-op.
    await dispatchWorker(toWorker.SAVE_NOW);
    await dispatchWorker(toWorker.LOAD_SAVE, { leagueId: legacyId });
    expect(fingerprint()).toEqual(after);
  }, 600000);
});
