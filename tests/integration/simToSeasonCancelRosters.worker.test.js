/**
 * Sim to Season Cancel vs. the draft, against the real worker + fake IndexedDB
 * (PR #1809 browser re-audit round 5, on ae58d909).
 *
 *   1. Flow control. On a slow browser the overlay fell many picks behind the
 *      worker, so a Cancel clicked at "Pick 51" reached the worker after the
 *      new season was saved ("Cancel came too late"). The worker now waits
 *      until the page reports the pick it just made as shown
 *      (SIM_BATCH_PROGRESS_SHOWN) before making the next one: it is never more
 *      than one pick ahead of the screen, and a Cancel at the shown pick stops
 *      within one pick. A page that stops reporting does not stall the run.
 *   2. Draft History == rosters. A Cancel mid-draft, at the post-draft
 *      boundary (minicamp), at the start of the save, and after it: for every
 *      pick, the Draft History row (GET_DRAFT_CLASS, what the UI shows) names
 *      the same player id, name and position as the drafting team's roster
 *      (GET_ROSTER), before and after resuming to 224/224.
 *   3. A pick that cannot be made (the team on the clock is at the roster
 *      limit) writes no DRAFT row: Draft History can never list a rookie the
 *      team does not have.
 */
import 'fake-indexeddb/auto';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { loadWorkerModule, dispatchWorker } from '../../src/testSupport/dynastySoakRunner.js';
import { cache } from '../../src/db/cache.js';
import { Transactions } from '../../src/db/index.js';
import { DEFAULT_TEAMS } from '../../src/data/default-teams.js';
import { toWorker, toUI } from '../../src/worker/protocol.js';

const USER = 0; // Buffalo
const payloadOf = (msg) => (msg?.payload?._jsonPayload ? JSON.parse(msg.payload._jsonPayload) : msg?.payload);
const send = (type, payload = {}) => globalThis.self.onmessage({ data: { type, payload } });

async function bootAtBuffaloClock(slotKey, rngSeed) {
  const boot = await dispatchWorker(toWorker.NEW_LEAGUE, { teams: DEFAULT_TEAMS, slotKey, options: { year: 2026, rngSeed, userTeamId: USER, salaryCap: 500 } }, { timeoutMs: 180000 });
  const leagueId = payloadOf(boot).activeLeagueId;
  await dispatchWorker(toWorker.LOAD_SAVE, { leagueId });
  cache.setMeta({ phase: 'draft', draftState: null });
  await dispatchWorker(toWorker.START_DRAFT, {}, { timeoutMs: 180000 });
  await dispatchWorker(toWorker.SIM_DRAFT_PICK, {}, { timeoutMs: 120000 }); // CPU picks to Buffalo's clock
  await dispatchWorker(toWorker.SAVE_NOW);
  const meta = cache.getMeta();
  expect(Number(meta.draftState.picks[meta.draftState.currentPickIndex].teamId), 'Buffalo is on the clock').toBe(USER);
  return { leagueId, seasonId: meta.currentSeasonId, startIndex: meta.draftState.currentPickIndex, total: meta.draftState.picks.length };
}

/** Runs Sim to Season with `onMessage` seeing every worker message (a stand-in for the page). */
async function simToSeason(onMessage) {
  globalThis.__dynastySoakBroadcast = (msg) => onMessage?.(msg.type, payloadOf(msg) ?? {});
  try {
    return await dispatchWorker(toWorker.SIM_TO_PHASE, { targetPhase: 'preseason' }, { timeoutMs: 600000 });
  } finally {
    globalThis.__dynastySoakBroadcast = null;
  }
}

/**
 * Draft History (the UI's GET_DRAFT_CLASS model) against the rosters (the UI's
 * GET_ROSTER): every pick names the player the drafting team actually has.
 */
async function expectDraftHistoryMatchesRosters(seasonId, expectedPicks) {
  const model = payloadOf(await dispatchWorker(toWorker.GET_DRAFT_CLASS, { seasonId })).model;
  const picks = (model?.picks ?? []).filter((p) => p.overall != null).sort((a, b) => a.overall - b.overall);
  expect(picks.map((p) => p.overall), 'one Draft History row per pick made, in order').toEqual(Array.from({ length: expectedPicks }, (_, i) => i + 1));
  expect(new Set(picks.map((p) => String(p.playerId))).size, 'no player drafted twice').toBe(expectedPicks);
  const rosters = new Map();
  for (const teamId of new Set(picks.map((p) => Number(p.draftTeamId)))) {
    const roster = payloadOf(await dispatchWorker(toWorker.GET_ROSTER, { teamId }));
    rosters.set(teamId, new Map((roster?.players ?? []).map((pl) => [String(pl.id), pl])));
  }
  const mismatches = [];
  for (const pick of picks) {
    const onRoster = rosters.get(Number(pick.draftTeamId))?.get(String(pick.playerId));
    const actual = onRoster ? { id: String(onRoster.id), name: onRoster.name, pos: onRoster.pos } : null;
    const listed = { id: String(pick.playerId), name: pick.playerName, pos: pick.pos };
    if (JSON.stringify(actual) !== JSON.stringify(listed)) mismatches.push({ overall: pick.overall, team: pick.draftTeamAbbr, listed, actual });
  }
  expect(mismatches, 'Draft History row == the drafting team\'s roster entry (id, name, position)').toEqual([]);
  // The draft's own record agrees too.
  const draftRows = (await Transactions.bySeason(seasonId)).filter((t) => t.type === 'DRAFT');
  expect(draftRows.length, 'DRAFT rows == picks made').toBe(expectedPicks);
  return picks.map((p) => ({ overall: p.overall, playerId: String(p.playerId), playerName: p.playerName, pos: p.pos, draftTeamId: Number(p.draftTeamId) }));
}

beforeAll(async () => {
  await loadWorkerModule();
  await dispatchWorker(toWorker.INIT);
}, 60000);

afterEach(() => {
  delete globalThis.__FGM_BATCH_DRAFT_PACING__;
  globalThis.__dynastySoakBroadcast = null;
});

describe.sequential('Sim to Season cancel: flow control and Draft History == rosters', () => {
  it('the auto-draft never runs ahead of the pick the page has shown; Cancel at the shown pick stops within one pick', async () => {
    const { seasonId, startIndex, total } = await bootAtBuffaloClock('save_slot_21', 2121);
    globalThis.__FGM_BATCH_DRAFT_PACING__ = { paceMs: 0, shownWaitMs: 2000 };
    const cancelAtShown = startIndex + 40;
    let shown = 0;
    let maxAhead = 0;
    let cancelClickedAt = null;
    await simToSeason((type, payload) => {
      if (type !== toUI.SIM_BATCH_PROGRESS || payload.draftPick == null) return;
      maxAhead = Math.max(maxAhead, payload.draftPick - Math.max(shown, startIndex));
      // A slow page: it shows each pick 30 ms after the worker posts it.
      setTimeout(() => {
        shown = Math.max(shown, payload.draftPick);
        send(toWorker.SIM_BATCH_PROGRESS_SHOWN, { draftPick: payload.draftPick });
        if (cancelClickedAt == null && shown >= cancelAtShown) {
          cancelClickedAt = shown; // the user clicks Cancel while "Pick N" is on screen
          send(toWorker.CANCEL_SIM_TO_PHASE);
        }
      }, 30);
    });
    const meta = cache.getMeta();
    expect(cancelClickedAt).toBe(cancelAtShown);
    expect(maxAhead, 'never more than one pick ahead of the screen').toBeLessThanOrEqual(1);
    expect(meta.phase).toBe('draft');
    expect(meta.draftState.pausedByCancel).toBe(true);
    expect(meta.draftState.currentPickIndex - cancelClickedAt, 'stopped within one pick of the shown pick').toBeLessThanOrEqual(1);
    await expectDraftHistoryMatchesRosters(seasonId, meta.draftState.currentPickIndex);
    expect(total).toBe(224);
  }, 600000);

  it('a page that stops reporting shown picks does not stall Sim to Season', async () => {
    const { seasonId, total } = await bootAtBuffaloClock('save_slot_22', 2222);
    globalThis.__FGM_BATCH_DRAFT_PACING__ = { paceMs: 0, shownWaitMs: 300 };
    const started = Date.now();
    await simToSeason(() => {});
    expect(cache.getMeta().phase).toBe('preseason');
    // At most a few 300 ms waits before it stops waiting, not one per pick.
    expect(Date.now() - started).toBeLessThan(120000);
    await expectDraftHistoryMatchesRosters(seasonId, total);
  }, 600000);

  const timings = [
    ['mid-draft', (type, payload, at) => type === toUI.SIM_BATCH_PROGRESS && payload.draftPick === at.startIndex + 60],
    ['at the post-draft boundary (draft complete, minicamp next)', (type, payload) => type === toUI.SIM_BATCH_PROGRESS && payload.stage === 'season_rollover'],
    ['once the new season is being saved (ignored: the save is all-or-nothing)', (type, payload) => type === toUI.SIM_BATCH_PROGRESS && payload.stage === 'season_commit'],
    ['after the new season was saved', (type) => type === toUI.SEASON_START],
  ];
  timings.forEach(([label, shouldCancel], i) => {
    it(`Cancel ${label}: Draft History matches the rosters, before and after resuming`, async () => {
      const at = await bootAtBuffaloClock(`save_slot_3${i}`, 3030 + i);
      let cancelled = false;
      const statuses = [];
      await simToSeason((type, payload) => {
        if (type === toUI.SIM_BATCH_STATUS) statuses.push(payload.status);
        if (!cancelled && shouldCancel(type, payload, at)) {
          cancelled = true;
          send(toWorker.CANCEL_SIM_TO_PHASE);
        }
      });
      expect(cancelled).toBe(true);
      const meta = cache.getMeta();
      const stoppedInDraft = meta.phase === 'draft';
      if (i <= 1) {
        expect(stoppedInDraft, 'a Cancel before the save stops in the draft').toBe(true);
        expect(statuses.at(-1)).toBe('cancelled');
      } else {
        expect(meta.phase, 'a Cancel once the save began is ignored').toBe('preseason');
        expect(statuses.at(-1)).toBe('completed');
      }
      const made = stoppedInDraft ? meta.draftState.currentPickIndex : at.total;
      if (i === 0) expect(made).toBe(at.startIndex + 60);
      if (i === 1) expect(made).toBe(at.total);
      const before = await expectDraftHistoryMatchesRosters(at.seasonId, made);

      // Reload: unchanged.
      await dispatchWorker(toWorker.LOAD_SAVE, { leagueId: at.leagueId });
      expect(await expectDraftHistoryMatchesRosters(at.seasonId, made)).toEqual(before);

      if (stoppedInDraft) {
        await dispatchWorker(toWorker.SIM_TO_PHASE, { targetPhase: 'preseason' }, { timeoutMs: 600000 });
        expect(cache.getMeta().phase).toBe('preseason');
        const all = await expectDraftHistoryMatchesRosters(at.seasonId, at.total);
        // The picks made before the cancel are unchanged.
        expect(all.slice(0, made)).toEqual(before);
      }
      const buffalo = (await expectDraftHistoryMatchesRosters(at.seasonId, at.total)).filter((p) => Number(p.draftTeamId) === USER);
      expect(buffalo).toHaveLength(7);
    }, 900000);
  });

  it('a pick the team on the clock cannot make (roster limit) writes no DRAFT row and stops Sim to Season with the reason', async () => {
    const { seasonId, startIndex } = await bootAtBuffaloClock('save_slot_25', 2525);
    // Fill Buffalo to the 90-player offseason limit (copies of a reserve).
    const template = cache.getPlayersByTeam(USER).sort((a, b) => (a.ovr ?? 0) - (b.ovr ?? 0))[0];
    for (let i = cache.getPlayersByTeam(USER).length; i < 90; i++) {
      cache.setPlayer({ ...template, id: `limit_pad_${i}`, name: `Reserve ${i}`, teamId: USER, status: 'active' });
    }
    expect(cache.getPlayersByTeam(USER).length).toBe(90);
    const draftRowsBefore = (await Transactions.bySeason(seasonId)).filter((t) => t.type === 'DRAFT').length;
    const notes = [];
    globalThis.__dynastySoakBroadcast = (msg) => {
      if (msg.type === toUI.NOTIFICATION || msg.type === toUI.ERROR) notes.push(String(payloadOf(msg)?.message ?? ''));
    };
    try {
      await dispatchWorker(toWorker.SIM_TO_PHASE, { targetPhase: 'preseason' }, { timeoutMs: 600000 });
    } finally {
      globalThis.__dynastySoakBroadcast = null;
    }
    expect(cache.getMeta().phase).toBe('draft');
    expect(cache.getMeta().draftState.currentPickIndex, 'rolled back to where it started').toBe(startIndex);
    expect(notes.some((m) => /BUF is at the 90-player roster limit and cannot make pick #/.test(m)), notes.join(' | ')).toBe(true);
    expect((await Transactions.bySeason(seasonId)).filter((t) => t.type === 'DRAFT').length, 'no phantom DRAFT row').toBe(draftRowsBefore);
    await expectDraftHistoryMatchesRosters(seasonId, startIndex);
  }, 600000);
});
