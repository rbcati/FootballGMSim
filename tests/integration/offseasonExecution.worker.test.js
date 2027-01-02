/**
 * Offseason EXECUTION integrity (follow-up to PR #1808, which fixed recording).
 *
 * Covers, against the real worker + fake IndexedDB:
 *   1. Confirm extension: the worker quote returns terms the worker accepts;
 *      committing them writes exactly one EXTEND transaction (a repeated
 *      confirm is idempotent), updates contract + cap, and survives reload.
 *   2. Contract expiry at re-signing → free agency: Let Walk, Decide Later and
 *      Pending expiring players leave the roster and enter the FA pool;
 *      extended players keep their new terms; other contracts tick down.
 *   3. Atomicity: a "Sim to Season" whose rollover is refused (Team-19-style
 *      53-player failure) leaves every league IndexedDB store byte-identical.
 *   4. Cancel is not failure: cancelling "Sim to Season" during the auto-draft
 *      KEEPS the picks already made, closes direct-write staging (later
 *      transaction/news writes persist), the draft stays paused (the draft
 *      room's CPU auto-advance makes no pick), and it can be resumed.
 *   5. Cancel during the post-draft rollover (where a user's Cancel almost
 *      always lands) stops in the draft with every pick kept; a Cancel sent
 *      while Sim to Season is still queued stops it before it starts.
 *   6. A refused short-roster Start Season writes nothing, and the
 *      minimum-contract fill changes no existing player record (also after
 *      reload).
 */
import 'fake-indexeddb/auto';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { loadWorkerModule, dispatchWorker } from '../../src/testSupport/dynastySoakRunner.js';
import { cache } from '../../src/db/cache.js';
import { Transactions, News, openDB, isDirectWriteStagingActive } from '../../src/db/index.js';
import { DEFAULT_TEAMS } from '../../src/data/default-teams.js';
import { getPlayerCapHit } from '../../src/core/teamValidation.js';
import AiLogic from '../../src/core/ai-logic.js';
import { toWorker, toUI } from '../../src/worker/protocol.js';

const USER = 0; // Buffalo
const payloadOf = (msg) => (msg?.payload?._jsonPayload ? JSON.parse(msg.payload._jsonPayload) : msg?.payload);

async function bootBuffalo(slotKey, rngSeed) {
  const boot = await dispatchWorker(toWorker.NEW_LEAGUE, { teams: DEFAULT_TEAMS, slotKey, options: { year: 2026, rngSeed, userTeamId: USER, salaryCap: 500 } }, { timeoutMs: 180000 });
  const leagueId = payloadOf(boot).activeLeagueId;
  await dispatchWorker(toWorker.LOAD_SAVE, { leagueId });
  return leagueId;
}

/** Deterministic JSON dump of every object store in the active league DB. */
async function dumpLeagueDb() {
  const db = await openDB();
  const names = [...db.objectStoreNames].sort();
  const out = {};
  for (const name of names) {
    out[name] = await new Promise((resolve, reject) => {
      const req = db.transaction(name, 'readonly').objectStore(name).getAll();
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return out;
}

function diffStores(before, after) {
  const changed = [];
  for (const name of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const a = JSON.stringify(before[name]);
    const b = JSON.stringify(after[name]);
    if (a === b) continue;
    const rowsA = before[name] ?? [];
    const rowsB = after[name] ?? [];
    const keyOf = (r, i) => String(r?.id ?? r?.key ?? i);
    const mapA = new Map(rowsA.map((r, i) => [keyOf(r, i), JSON.stringify(r)]));
    const diffs = [];
    rowsB.forEach((r, i) => { const k = keyOf(r, i); if (mapA.get(k) !== JSON.stringify(r)) diffs.push(k); });
    for (const k of mapA.keys()) if (!rowsB.some((r, i) => keyOf(r, i) === k)) diffs.push(`-${k}`);
    let detail = '';
    if (diffs.length) {
      const k = diffs[0];
      const ra = rowsA.find((r, i) => keyOf(r, i) === k) ?? {};
      const rb = rowsB.find((r, i) => keyOf(r, i) === k) ?? {};
      const fields = [...new Set([...Object.keys(ra), ...Object.keys(rb)])].filter((f) => JSON.stringify(ra[f]) !== JSON.stringify(rb[f]));
      detail = ` first=${k} fields=${fields.slice(0, 8).join(',')}`;
    }
    changed.push(`${name}: ${rowsA.length}→${rowsB.length} rows, ${diffs.length} differing${detail}`);
  }
  return changed;
}

beforeAll(async () => {
  await loadWorkerModule();
  await dispatchWorker(toWorker.INIT);
}, 60000);

afterEach(() => vi.restoreAllMocks());

describe.sequential('offseason execution', () => {
  let leagueId;
  let extended;

  it('commits a confirmed extension exactly once with worker-quoted terms and persists it', async () => {
    leagueId = await bootBuffalo('save_slot_1', 2311);
    cache.setMeta({ phase: 'offseason_resign' });
    const expiring = cache.getPlayersByTeam(USER).filter((p) => Number(p.contract?.years) <= 1);
    expect(expiring.length).toBeGreaterThan(3);

    let quote = null;
    const refusals = [];
    for (const p of expiring) {
      const res = await dispatchWorker(toWorker.GET_EXTENSION_QUOTE, { playerId: p.id, teamId: USER });
      expect(res.type).toBe(toUI.EXTENSION_QUOTE);
      const q = payloadOf(res);
      if (!q.canCommit) {
        // A refusal must always explain itself.
        expect(String(q.blockReason ?? '')).not.toBe('');
        refusals.push(`${p.name}: ${q.blockCode} ${q.blockReason}`);
        continue;
      }
      quote = q;
      extended = p;
      break;
    }
    expect(quote, `at least one expiring Buffalo player should accept his quoted terms (cap room ${cache.getTeam(USER).capRoom}):\n${refusals.join('\n')}`).toBeTruthy();

    const beforeCap = cache.getTeam(USER).capUsed;
    const priorHit = getPlayerCapHit(cache.getPlayer(extended.id));
    const accepted = await dispatchWorker(toWorker.EXTEND_CONTRACT, { playerId: extended.id, teamId: USER, contract: quote.terms });
    expect(accepted.payload.status, JSON.stringify(accepted.payload)).toBe('accepted');
    expect(cache.getPlayer(extended.id)).toMatchObject({ teamId: USER, extensionDecision: 'extended', contract: quote.terms });
    expect(cache.getTeam(USER).capUsed).toBeCloseTo(beforeCap - priorHit + getPlayerCapHit(cache.getPlayer(extended.id)), 4);

    // A second click on Confirm must not write a second transaction.
    const again = await dispatchWorker(toWorker.EXTEND_CONTRACT, { playerId: extended.id, teamId: USER, contract: quote.terms });
    expect(again.payload).toMatchObject({ status: 'accepted', alreadyCommitted: true });
    const extendRows = (await Transactions.loadRecent(4000)).filter((t) => t.type === 'EXTEND' && String(t.details?.playerId) === String(extended.id));
    expect(extendRows).toHaveLength(1);

    await dispatchWorker(toWorker.SAVE_NOW);
    await dispatchWorker(toWorker.LOAD_SAVE, { leagueId });
    expect(cache.getPlayer(extended.id)).toMatchObject({ extensionDecision: 'extended', contract: quote.terms });
  }, 240000);

  it('releases Let Walk, Decide Later and Pending expirings into the FA pool when re-signing closes', async () => {
    const roster = cache.getPlayersByTeam(USER);
    const expiring = roster.filter((p) => Number(p.contract?.years) <= 1 && String(p.id) !== String(extended.id));
    expect(expiring.length).toBeGreaterThanOrEqual(3);
    const [walk, defer, pending] = expiring;
    await dispatchWorker(toWorker.UPDATE_PLAYER_MANAGEMENT, { playerId: walk.id, teamId: USER, updates: { extensionDecision: 'let_walk' } });
    await dispatchWorker(toWorker.UPDATE_PLAYER_MANAGEMENT, { playerId: defer.id, teamId: USER, updates: { extensionDecision: 'deferred' } });
    const veteran = roster.find((p) => Number(p.contract?.years) >= 3 && Number(p.age) <= 27);
    expect(veteran).toBeTruthy();
    const veteranYears = Number(veteran.contract.years);
    const extendedTerms = structuredClone(cache.getPlayer(extended.id).contract);

    const advanced = await dispatchWorker(toWorker.ADVANCE_OFFSEASON, {}, { timeoutMs: 180000 });
    expect(advanced.type).toBe(toUI.OFFSEASON_PHASE);
    expect(cache.getMeta().phase).toBe('free_agency');

    for (const p of [walk, defer, pending]) {
      expect(cache.getPlayer(p.id), p.name).toMatchObject({ teamId: null, status: 'free_agent', lastTeamId: USER });
    }
    expect(cache.getPlayer(extended.id)).toMatchObject({ teamId: USER, contract: extendedTerms });
    expect(Number(cache.getPlayer(veteran.id).contract.years)).toBe(veteranYears - 1);

    const fa = payloadOf(await dispatchWorker(toWorker.GET_FREE_AGENTS));
    const poolIds = new Set((fa.freeAgents ?? []).map((p) => String(p.id)));
    for (const p of [walk, defer, pending]) expect(poolIds.has(String(p.id)), `${p.name} in FA pool`).toBe(true);
    // League-wide expiry refills the market (previously ~1 player). The size
    // depends on the seed: 45 to 70 over the seeds tried.
    expect(poolIds.size).toBeGreaterThan(40);

    const expiredRows = (await Transactions.loadRecent(4000)).filter((t) => t.type === 'CONTRACT_EXPIRED');
    expect(expiredRows.find((t) => String(t.details?.playerId) === String(walk.id))?.details?.reason).toBe('let_walk');
    expect(expiredRows.find((t) => String(t.details?.playerId) === String(defer.id))?.details?.reason).toBe('deferred');

    await dispatchWorker(toWorker.SAVE_NOW);
    await dispatchWorker(toWorker.LOAD_SAVE, { leagueId });
    expect(cache.getPlayer(walk.id)).toMatchObject({ teamId: null, status: 'free_agent' });
  }, 300000);

  it('rolls a failed Sim to Season back so the save is byte-identical', async () => {
    const id = await bootBuffalo('save_slot_3', 1919);
    cache.setMeta({ phase: 'draft', draftState: null });
    await dispatchWorker(toWorker.START_DRAFT, {}, { timeoutMs: 180000 });
    await dispatchWorker(toWorker.SAVE_NOW);
    const before = await dumpLeagueDb();
    const phaseBefore = cache.getMeta().phase;
    const pickIndexBefore = cache.getMeta().draftState.currentPickIndex;

    // Team-19-style failure: the rollover cannot reach 53 for one AI team.
    vi.spyOn(AiLogic, 'ensureMinimumRosters').mockResolvedValue({
      failures: [{ teamId: 19, rosterCount: 51, missing: 2 }],
      signedByTeam: new Map(),
      completionCandidateIdsByTeam: new Map(),
      teamsChecked: 32,
    });
    vi.spyOn(AiLogic, 'executeAICapManagement').mockResolvedValue({ failures: [], teamsManaged: 0 });

    const result = await dispatchWorker(toWorker.SIM_TO_PHASE, { targetPhase: 'preseason' }, { timeoutMs: 600000 });
    expect(result.type).toBe(toUI.FULL_STATE);
    expect(cache.getMeta().phase).toBe(phaseBefore);
    expect(cache.getMeta().draftState.currentPickIndex).toBe(pickIndexBefore);

    const after = await dumpLeagueDb();
    const changed = diffStores(before, after);
    expect(changed, 'league IndexedDB must be byte-identical after a failed transition').toEqual([]);
    expect(JSON.stringify(after)).toBe(JSON.stringify(before));

    // And reloading the save shows the same pre-attempt state.
    await dispatchWorker(toWorker.LOAD_SAVE, { leagueId: id });
    expect(cache.getMeta().phase).toBe('draft');
    expect(cache.getMeta().draftState.currentPickIndex).toBe(pickIndexBefore);
  }, 700000);

  it('cancelling Sim to Season mid-draft keeps the picks, closes staging, persists later writes and can resume', async () => {
    const id = await bootBuffalo('save_slot_5', 3131);
    cache.setMeta({ phase: 'draft', draftState: null });
    await dispatchWorker(toWorker.START_DRAFT, {}, { timeoutMs: 180000 });
    await dispatchWorker(toWorker.SAVE_NOW);
    const draftSeasonId = cache.getMeta().currentSeasonId;
    const startIndex = cache.getMeta().draftState.currentPickIndex;
    const totalPicks = cache.getMeta().draftState.picks.length;
    const draftRowsBefore = (await Transactions.loadRecent(100000)).filter((t) => t.type === 'DRAFT').length;
    // Cancel only after Buffalo's first pick and at least two picks overall,
    // so the kept picks include a user-team pick and several AI picks.
    const userFirstIndex = cache.getMeta().draftState.picks.findIndex((pick, i) => i >= startIndex && Number(pick.teamId) === USER);
    expect(userFirstIndex).toBeGreaterThanOrEqual(startIndex);
    const cancelAfter = Math.max(userFirstIndex, startIndex + 1);

    // Cancel the way the UI does (CANCEL_SIM_TO_PHASE goes straight to
    // onmessage, ahead of the running batch).
    let cancelSent = false;
    const watcher = setInterval(() => {
      if (cancelSent) return;
      if ((cache.getMeta()?.draftState?.currentPickIndex ?? 0) > cancelAfter) {
        cancelSent = true;
        globalThis.self.onmessage({ data: { type: toWorker.CANCEL_SIM_TO_PHASE, payload: {} } });
      }
    }, 0);
    let result;
    try {
      result = await dispatchWorker(toWorker.SIM_TO_PHASE, { targetPhase: 'preseason' }, { timeoutMs: 600000 });
    } finally {
      clearInterval(watcher);
    }
    expect(cancelSent).toBe(true);
    expect(result.type).toBe(toUI.FULL_STATE);

    // Staging is closed immediately after the cancel.
    expect(isDirectWriteStagingActive()).toBe(false);

    const meta = cache.getMeta();
    expect(meta.phase).toBe('draft');
    const cancelledIndex = meta.draftState.currentPickIndex;
    expect(cancelledIndex).toBeGreaterThan(startIndex);
    expect(cancelledIndex).toBeLessThan(totalPicks);
    const kept = meta.draftState.picks.slice(startIndex, cancelledIndex)
      .map((pick) => ({ playerId: pick.playerId, teamId: pick.teamId }));
    expect(kept.length).toBeGreaterThanOrEqual(2);
    const keptUser = kept.filter((row) => Number(row.teamId) === USER);
    expect(keptUser.length, 'a Buffalo pick is among the kept picks').toBeGreaterThanOrEqual(1);
    // Picks after the cancel point were not made.
    expect(meta.draftState.picks.slice(cancelledIndex).every((pick) => pick.playerId == null)).toBe(true);
    for (const row of kept) {
      expect(row.playerId).toBeDefined();
      expect(String(cache.getPlayer(row.playerId)?.teamId)).toBe(String(row.teamId));
      expect(cache.getPlayer(row.playerId)?.status).toBe('active');
    }
    console.log(`[cancel-regression] startIndex=${startIndex} userFirstIndex=${userFirstIndex} cancelledIndex=${cancelledIndex} kept=${kept.length} keptUser=${keptUser.length} total=${totalPicks}`);

    // Writes after the cancel go straight to IndexedDB (the Codex scenario).
    const marker = `cancel-regression-${Date.now()}`;
    await Transactions.add({ type: 'TEST_MARKER', seasonId: meta.currentSeasonId, week: 0, teamId: USER, details: { marker } });
    await News.add({ type: 'test_marker', headline: marker, seasonId: meta.currentSeasonId, timestamp: Date.now() });

    // Reload: the kept picks, the advanced pick index, their DRAFT rows and
    // the later writes all come back from IndexedDB.
    await dispatchWorker(toWorker.LOAD_SAVE, { leagueId: id });
    expect(cache.getMeta().phase).toBe('draft');
    expect(cache.getMeta().draftState.currentPickIndex).toBe(cancelledIndex);
    expect(cache.getMeta().draftState.picks.slice(startIndex, cancelledIndex).map((pick) => ({ playerId: pick.playerId, teamId: pick.teamId }))).toEqual(kept);
    for (const row of kept) {
      expect(String(cache.getPlayer(row.playerId)?.teamId)).toBe(String(row.teamId));
      expect(cache.getPlayer(row.playerId)?.status).toBe('active');
    }
    const txAfter = await Transactions.loadRecent(100000);
    // Exactly one DRAFT row per kept pick, on the picking team.
    const keptRows = txAfter.filter((t) => t.type === 'DRAFT' && kept.some((row) => String(row.playerId) === String(t.details?.playerId ?? t.playerId)));
    expect(txAfter.filter((t) => t.type === 'DRAFT').length - draftRowsBefore).toBe(kept.length);
    expect(keptRows.map((t) => [String(t.details?.playerId ?? t.playerId), Number(t.teamId)]).sort())
      .toEqual(kept.map((row) => [String(row.playerId), Number(row.teamId)]).sort());
    expect(txAfter.some((t) => t.type === 'TEST_MARKER' && t.details?.marker === marker)).toBe(true);
    expect((await News.getRecent(100000)).some((n) => n.headline === marker)).toBe(true);

    // The draft stays paused after the cancel (and across reload): the draft
    // room's CPU auto-advance (SIM_DRAFT_PICK { auto: true }) makes no pick,
    // so the run really stops where the user cancelled it.
    const pausedView = payloadOf(await dispatchWorker(toWorker.GET_DRAFT_STATE));
    expect(pausedView.pausedByCancel).toBe(true);
    expect(pausedView.currentPickIndex).toBe(cancelledIndex);
    await dispatchWorker(toWorker.SIM_DRAFT_PICK, { auto: true });
    expect(cache.getMeta().draftState.currentPickIndex, 'auto-advance ignored while paused').toBe(cancelledIndex);
    expect(cache.getMeta().draftState.pausedByCancel).toBe(true);

    // Resume: re-running Sim to Season finishes the remaining picks and the
    // rollover, and the picks kept at cancel stay with their teams.
    const resumed = await dispatchWorker(toWorker.SIM_TO_PHASE, { targetPhase: 'preseason' }, { timeoutMs: 600000 });
    expect(resumed.type).toBe(toUI.FULL_STATE);
    expect(cache.getMeta()).toMatchObject({ phase: 'preseason', year: 2027 });
    expect(cache.getMeta().draftState?.pausedByCancel ?? false, 'resume clears the pause').toBe(false);
    expect(isDirectWriteStagingActive()).toBe(false);
    for (const row of kept) expect(String(cache.getPlayer(row.playerId)?.teamId)).toBe(String(row.teamId));

    // The finished class: every slot filled exactly once, no player twice, and
    // every pick (Buffalo's included) a real active player on the drafting team.
    const classRows = (await Transactions.bySeason(draftSeasonId)).filter((t) => t.type === 'DRAFT');
    expect(classRows.length).toBe(totalPicks);
    expect(classRows.map((t) => Number(t.details?.overall)).sort((a, b) => a - b), 'every slot 1..N exactly once')
      .toEqual(Array.from({ length: totalPicks }, (_, i) => i + 1));
    expect(new Set(classRows.map((t) => String(t.details?.playerId ?? t.playerId))).size, 'no player drafted twice').toBe(totalPicks);
    for (const row of classRows) {
      const player = cache.getPlayer(row.details?.playerId ?? row.playerId);
      expect({ pick: row.details?.overall, teamId: Number(player?.teamId), status: player?.status })
        .toEqual({ pick: row.details?.overall, teamId: Number(row.teamId), status: 'active' });
    }
    const buffaloRows = classRows.filter((t) => Number(t.teamId) === USER);
    expect(buffaloRows.map((t) => t.details?.round).sort()).toEqual([1, 2, 3, 4, 5, 6, 7]);
    const buffaloRoster = new Set(cache.getPlayersByTeam(USER).map((p) => String(p.id)));
    for (const row of buffaloRows) expect(buffaloRoster.has(String(row.details?.playerId ?? row.playerId)), 'Buffalo rookie on the roster').toBe(true);
    // Draft History: no "—" picks, and Buffalo's are attributed BUF.
    const model = payloadOf(await dispatchWorker(toWorker.GET_DRAFT_CLASS, { seasonId: draftSeasonId })).model;
    expect(model.picks).toHaveLength(totalPicks);
    expect(model.picks.filter((p) => !p.draftTeamAbbr), 'no "—" picks').toEqual([]);
    const buffaloPicks = model.picks.filter((p) => p.draftTeamAbbr === 'BUF');
    expect(buffaloPicks).toHaveLength(7);
    for (const pick of buffaloPicks) expect(pick).toMatchObject({ draftTeamId: USER, currentTeamId: USER, currentTeamAbbr: 'BUF' });
    console.log(`[cancel-regression] resumed: classRows=${classRows.length} uniqueSlots=${new Set(classRows.map((t) => t.details?.overall)).size} buffaloRounds=${buffaloRows.map((t) => t.details?.round).sort().join(',')} dashPicks=${model.picks.filter((p) => !p.draftTeamAbbr).length}`);
  }, 900000);

  it('Cancel during the post-draft season rollover stops Sim to Season in the draft: every pick kept, nothing rolled over, resumable', async () => {
    // PR #1809 re-audit on c35b7675: Sim to Season started from the draft room
    // (Buffalo on the clock). The remaining picks take about a second; the
    // season rollover after them takes several, so a user's Cancel lands in
    // the rollover. It used to be ignored there: the run committed the new
    // season and then reported "cancelled" from preseason.
    const id = await bootBuffalo('save_slot_8', 8282);
    cache.setMeta({ phase: 'draft', draftState: null });
    await dispatchWorker(toWorker.START_DRAFT, {}, { timeoutMs: 180000 });
    await dispatchWorker(toWorker.SIM_DRAFT_PICK, {}, { timeoutMs: 120000 }); // to Buffalo's clock
    await dispatchWorker(toWorker.SAVE_NOW);
    const before = cache.getMeta();
    const startIndex = before.draftState.currentPickIndex;
    const totalPicks = before.draftState.picks.length;
    expect(Number(before.draftState.picks[startIndex].teamId), 'Buffalo is on the clock').toBe(USER);
    const yearBefore = before.year;
    const seasonsBefore = (await dumpLeagueDb()).seasons;
    const draftRowsBefore = (await Transactions.loadRecent(100000)).filter((t) => t.type === 'DRAFT').length;

    // Cancel once the last pick is in and the rollover is under way (the
    // post-draft minicamp has already adjusted the rookies).
    let cancelSent = false;
    let cancelPickIndex = null;
    const firstPickPlayer = () => cache.getPlayer(cache.getMeta()?.draftState?.picks?.[0]?.playerId);
    const watcher = setInterval(() => {
      if (cancelSent) return;
      const ds = cache.getMeta()?.draftState;
      if (ds && ds.currentPickIndex >= ds.picks.length && firstPickPlayer()?.minicampAdjustment) {
        cancelSent = true;
        cancelPickIndex = ds.currentPickIndex;
        globalThis.self.onmessage({ data: { type: toWorker.CANCEL_SIM_TO_PHASE, payload: {} } });
      }
    }, 0);
    const statuses = [];
    globalThis.__dynastySoakBroadcast = ({ type, payload }) => {
      if (type === toUI.SIM_BATCH_STATUS) statuses.push(payloadOf({ payload })?.status);
    };
    try {
      await dispatchWorker(toWorker.SIM_TO_PHASE, { targetPhase: 'preseason' }, { timeoutMs: 600000 });
    } finally {
      clearInterval(watcher);
      globalThis.__dynastySoakBroadcast = null;
    }
    expect(cancelSent).toBe(true);
    expect(cancelPickIndex).toBe(totalPicks);
    expect(statuses.at(-1), 'the run reports cancelled').toBe('cancelled');

    // Stopped in the draft: every pick made and kept, no rollover, paused.
    const check = () => {
      const meta = cache.getMeta();
      expect({ phase: meta.phase, year: meta.year }).toEqual({ phase: 'draft', year: yearBefore });
      expect(meta.draftState.currentPickIndex).toBe(totalPicks);
      expect(meta.draftState.pausedByCancel).toBe(true);
      for (const pick of meta.draftState.picks) {
        const player = cache.getPlayer(pick.playerId);
        expect({ teamId: Number(player?.teamId), status: player?.status, minicamp: player?.minicampAdjustment ?? null })
          .toEqual({ teamId: Number(pick.teamId), status: 'active', minicamp: null });
      }
      // Undrafted prospects were not released to free agency by the rollover.
      expect(cache.getAllPlayers().some((p) => p.status === 'draft_eligible')).toBe(true);
    };
    check();
    expect(isDirectWriteStagingActive()).toBe(false);
    const txAfter = await Transactions.loadRecent(100000);
    expect(txAfter.filter((t) => t.type === 'DRAFT').length - draftRowsBefore, 'one DRAFT row per batch pick').toBe(totalPicks - startIndex);
    expect((await dumpLeagueDb()).seasons, 'no season archived').toEqual(seasonsBefore);

    // Survives reload.
    await dispatchWorker(toWorker.LOAD_SAVE, { leagueId: id });
    check();

    // The draft room's CPU auto-advance does not start the season on its own.
    await dispatchWorker(toWorker.SIM_DRAFT_PICK, { auto: true });
    expect(cache.getMeta().phase).toBe('draft');

    // Resume: Sim to Season runs just the rollover.
    await dispatchWorker(toWorker.SIM_TO_PHASE, { targetPhase: 'preseason' }, { timeoutMs: 600000 });
    expect(cache.getMeta()).toMatchObject({ phase: 'preseason', year: yearBefore + 1 });
    const draftSeasonId = before.currentSeasonId;
    const classRows = (await Transactions.bySeason(draftSeasonId)).filter((t) => t.type === 'DRAFT');
    expect(classRows.map((t) => Number(t.details?.overall)).sort((x, y) => x - y)).toEqual(Array.from({ length: totalPicks }, (_, i) => i + 1));
    console.log(`[cancel-rollover] startIndex=${startIndex} cancelAt=${cancelPickIndex} statuses=${statuses.join('>')}`);
  }, 900000);

  it('a Cancel sent while Sim to Season is still queued behind other worker work stops it before it starts', async () => {
    await bootBuffalo('save_slot_10', 1010);
    cache.setMeta({ phase: 'draft', draftState: null });
    await dispatchWorker(toWorker.START_DRAFT, {}, { timeoutMs: 180000 });
    const startIndex = cache.getMeta().draftState.currentPickIndex;
    // A draft-room sim is running; Sim to Season queues behind it and the
    // user cancels before it starts.
    const draftRoom = dispatchWorker(toWorker.SIM_DRAFT_PICK, {}, { timeoutMs: 120000 });
    const batch = dispatchWorker(toWorker.SIM_TO_PHASE, { targetPhase: 'preseason' }, { timeoutMs: 600000 });
    await new Promise((r) => queueMicrotask(r));
    await new Promise((r) => queueMicrotask(r));
    globalThis.self.onmessage({ data: { type: toWorker.CANCEL_SIM_TO_PHASE, payload: {} } });
    await draftRoom;
    const userClockIndex = cache.getMeta().draftState.currentPickIndex;
    expect(userClockIndex).toBeGreaterThanOrEqual(startIndex);
    await batch;
    expect(cache.getMeta().phase).toBe('draft');
    expect(cache.getMeta().draftState.currentPickIndex, 'the cancelled batch made no pick').toBe(userClockIndex);
    // The cancel is used up: the next Sim to Season runs.
    await dispatchWorker(toWorker.SIM_TO_PHASE, { targetPhase: 'preseason' }, { timeoutMs: 600000 });
    expect(cache.getMeta().phase).toBe('preseason');
  }, 900000);

  it('opening the Sim to Season confirm stops a draft-room CPU run already under way within one pick', async () => {
    // PR #1809 audit on f92250aa: "+31 picks under the open confirm" (64->95,
    // 96->127, 128->159). Each jump is one draft-room CPU run (one
    // SIM_DRAFT_PICK { auto } that picks until Buffalo's next pick). A run that
    // had already started when the confirm opened could not be stopped by the
    // UI's timer pause; the worker hold (handled ahead of the queue) stops it.
    await bootBuffalo('save_slot_11', 1111);
    cache.setMeta({ phase: 'draft', draftState: null });
    await dispatchWorker(toWorker.START_DRAFT, {}, { timeoutMs: 180000 });
    await dispatchWorker(toWorker.SIM_DRAFT_PICK, {}, { timeoutMs: 120000 }); // Buffalo on the clock
    const best = cache.getAllPlayers().filter((p) => p.status === 'draft_eligible').sort((a, b) => b.ovr - a.ovr)[0];
    await dispatchWorker(toWorker.MAKE_DRAFT_PICK, { playerId: best.id }, { timeoutMs: 120000 });
    const runStart = cache.getMeta().draftState.currentPickIndex;
    const nextUser = cache.getMeta().draftState.picks.findIndex((pick, i) => i >= runStart && Number(pick.teamId) === USER);
    expect(nextUser - runStart, 'a long CPU run is ahead').toBeGreaterThan(20);

    const hold = (on) => globalThis.self.onmessage({ data: { type: toWorker.SET_DRAFT_AUTOMATION_HOLD, payload: { hold: on } } });
    let heldAt = null;
    const watcher = setInterval(() => {
      const idx = cache.getMeta()?.draftState?.currentPickIndex ?? 0;
      if (heldAt == null && idx >= runStart + 2) { heldAt = idx; hold(true); }
    }, 0);
    try {
      const reply = await dispatchWorker(toWorker.SIM_DRAFT_PICK, { auto: true }, { timeoutMs: 120000 });
      expect(reply.type).toBe(toUI.DRAFT_STATE);
    } finally {
      clearInterval(watcher);
    }
    expect(heldAt).not.toBeNull();
    const stoppedAt = cache.getMeta().draftState.currentPickIndex;
    expect(stoppedAt - heldAt, 'stops within one pick of the hold').toBeLessThanOrEqual(1);
    expect(stoppedAt).toBeLessThan(nextUser);

    // While held, the draft room's CPU run and its clock pick do nothing.
    await dispatchWorker(toWorker.SIM_DRAFT_PICK, { auto: true });
    expect(cache.getMeta().draftState.currentPickIndex).toBe(stoppedAt);
    hold(false);
    await dispatchWorker(toWorker.SIM_DRAFT_PICK, { auto: true });
    expect(cache.getMeta().draftState.currentPickIndex, 'released: the CPU run resumes at the same pick').toBe(nextUser);
    console.log(`[draft-hold] runStart=${runStart} heldAt=${heldAt} stoppedAt=${stoppedAt} nextUser=${nextUser}`);
  }, 900000);

  it('a refused short-roster Start Season and the minimum-contract fill leave every existing player record untouched, across reload', async () => {
    // PR #1809 browser audit: veterans were reported with a different
    // position/OVR/contract after Start Season at 51/53 plus the fill.
    const id = await bootBuffalo('save_slot_7', 5151);
    cache.setMeta({ phase: 'preseason' });
    while (cache.getPlayersByTeam(USER).length > 51) {
      const cheapest = cache.getPlayersByTeam(USER).slice().sort((a, b) => getPlayerCapHit(a) - getPlayerCapHit(b))[0];
      await dispatchWorker(toWorker.RELEASE_PLAYER, { playerId: cheapest.id, teamId: USER });
    }
    expect(cache.getPlayersByTeam(USER)).toHaveLength(51);
    await dispatchWorker(toWorker.SAVE_NOW);
    const before = await dumpLeagueDb();
    const recordsOf = () => new Map(cache.getAllPlayers().map((p) => [String(p.id), JSON.stringify(p)]));
    const playersBefore = recordsOf();
    const veterans = cache.getPlayersByTeam(USER).map((p) => String(p.id));

    // Refused Start Season: nothing in the save changes.
    await expect(dispatchWorker(toWorker.ADVANCE_WEEK, {})).rejects.toThrow(/Roster minimum not met! You have 51\/53/);
    expect(cache.getMeta().phase).toBe('preseason');
    expect(diffStores(before, await dumpLeagueDb()), 'a refused Start Season writes nothing').toEqual([]);
    const changedRecords = (map) => [...playersBefore].filter(([pid, json]) => map.get(pid) !== json).map(([pid]) => pid);
    expect(changedRecords(recordsOf()), 'no player record changes on a refused Start Season').toEqual([]);

    // The fill only adds minimum-contract signings: every player who was
    // already in the league keeps an identical record (position, ratings,
    // contract, team), and the 51 veterans stay on Buffalo.
    await dispatchWorker(toWorker.FILL_ROSTER_TO_MINIMUM, { teamId: USER }, { timeoutMs: 120000 });
    const signed = cache.getPlayersByTeam(USER).filter((p) => !veterans.includes(String(p.id)));
    expect(cache.getPlayersByTeam(USER).length).toBe(51 + signed.length);
    const pickedUp = new Set(signed.map((p) => String(p.id)));
    expect(changedRecords(recordsOf()).filter((pid) => !pickedUp.has(pid)), 'fill changes only the players it signs').toEqual([]);

    // And all of it survives a reload.
    // Every field must match after reload; the contract is compared on its
    // terms (the load repair drops bookkeeping-only keys such as startYear).
    const TERMS = ['baseAnnual', 'signingBonus', 'years', 'yearsTotal', 'yearsRemaining', 'guaranteedPct', 'guaranteedMoney'];
    const termsOf = () => new Map(cache.getAllPlayers().map((p) => [String(p.id), JSON.stringify({
      ...p,
      contract: Object.fromEntries(TERMS.map((key) => [key, p.contract?.[key]])),
    })]));
    await dispatchWorker(toWorker.SAVE_NOW);
    const afterFill = termsOf();
    await dispatchWorker(toWorker.LOAD_SAVE, { leagueId: id });
    const reloaded = termsOf();
    expect([...afterFill].filter(([pid, json]) => reloaded.get(pid) !== json).map(([pid]) => pid), 'player records identical after reload').toEqual([]);
    for (const p of signed) {
      const row = cache.getPlayer(p.id);
      expect({ baseAnnual: row.baseAnnual, signingBonus: row.signingBonus, years: row.years, yearsTotal: row.yearsTotal })
        .toEqual({ baseAnnual: row.contract.baseAnnual, signingBonus: row.contract.signingBonus, years: row.contract.yearsRemaining, yearsTotal: row.contract.yearsTotal });
    }
    for (const pid of veterans) expect(Number(cache.getPlayer(pid)?.teamId)).toBe(USER);
    console.log(`[refused-start] veterans=${veterans.length} signed=${signed.length} roster=${cache.getPlayersByTeam(USER).length}`);
  }, 600000);

  it('Sim to Season from the draft completes with every AI team at 53, and the user can fill to 53 in one action', async () => {
    const id = await bootBuffalo('save_slot_4', 2027);
    // Mark the season complete so the rollover archives it.
    cache.setMeta({ phase: 'offseason_resign', championTeamId: 1 });
    await dispatchWorker(toWorker.ADVANCE_OFFSEASON, {}, { timeoutMs: 180000 });
    const completedSeasonId = cache.getMeta().currentSeasonId;
    // The completed-season archive reads the season's transactions while the
    // auto-draft's DRAFT rows are still staged; it must see them.
    const archiveReads = [];
    const bySeason = Transactions.bySeason;
    vi.spyOn(Transactions, 'bySeason').mockImplementation(async (seasonId) => {
      const rows = await bySeason(seasonId);
      archiveReads.push({ seasonId, draftRows: rows.filter((t) => String(t.type).toUpperCase() === 'DRAFT').length });
      return rows;
    });
    const started = Date.now();
    const result = await dispatchWorker(toWorker.SIM_TO_PHASE, { targetPhase: 'preseason' }, { timeoutMs: 600000 });
    expect(result.type).toBe(toUI.FULL_STATE);
    expect(cache.getMeta()).toMatchObject({ phase: 'preseason', year: 2027 });
    const archiveRead = archiveReads.filter((r) => r.seasonId === completedSeasonId).at(-1);
    expect(archiveRead?.draftRows, 'DRAFT rows visible to the season archive').toBe(224);
    expect(Date.now() - started).toBeLessThan(240000);
    for (const team of cache.getAllTeams()) {
      if (team.id === USER) continue;
      expect(cache.getPlayersByTeam(team.id).length, team.abbr).toBeGreaterThanOrEqual(53);
    }
    // Undrafted prospects became free agents.
    expect(cache.getAllPlayers().some((p) => p.status === 'draft_eligible')).toBe(false);
    const userBefore = cache.getPlayersByTeam(USER).length;
    if (userBefore < 53) {
      const filled = await dispatchWorker(toWorker.FILL_ROSTER_TO_MINIMUM, { teamId: USER }, { timeoutMs: 120000 });
      expect(filled.type).toBe(toUI.STATE_UPDATE);
      expect(cache.getPlayersByTeam(USER).length).toBe(53);
      const fillRows = (await Transactions.loadRecent(4000)).filter((t) => t.type === 'SIGN' && t.details?.source === 'user_roster_fill');
      expect(fillRows.length).toBe(53 - userBefore);
    }
    await dispatchWorker(toWorker.SAVE_NOW);
    await dispatchWorker(toWorker.LOAD_SAVE, { leagueId: id });
    expect(cache.getMeta()).toMatchObject({ phase: 'preseason', year: 2027 });
  }, 700000);
});
