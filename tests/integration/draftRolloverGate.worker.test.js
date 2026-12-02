/**
 * Draft attribution and START_DRAFT idempotency (PR #1809 stage 3).
 *
 * Reproduced: with Buffalo (team id 0) as the user, Draft History showed
 * 217 attributed picks + 7 "—" picks per class (one per round), Buffalo was
 * missing from the 31-team filter and from team draft grades. The rookies were
 * real Buffalo players; core/draftClassHistory.js treated team id 0 as "no
 * team" (num() maps null to 0, then `> 0` / `!id` tests).
 *
 * Also: handleStartNewSeason only checked the phase, so a START_NEW_SEASON
 * during an uninitialised or unfinished draft (e.g. after the UI's START_DRAFT
 * request timed out) rolled the season over past the remaining picks.
 *
 * Covers two consecutive draft classes end to end through the real worker.
 */
import 'fake-indexeddb/auto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadWorkerModule, dispatchWorker } from '../../src/testSupport/dynastySoakRunner.js';
import { cache } from '../../src/db/cache.js';
import { Transactions } from '../../src/db/index.js';
import { DEFAULT_TEAMS } from '../../src/data/default-teams.js';
import { toWorker, toUI } from '../../src/worker/protocol.js';

const USER = 0; // Buffalo
const payloadOf = (msg) => (msg?.payload?._jsonPayload ? JSON.parse(msg.payload._jsonPayload) : msg?.payload);
const TERMINAL = new Set([toUI.DRAFT_STATE, toUI.FULL_STATE, toUI.ERROR]);

// Draft messages answer with DRAFT_STATE, or FULL_STATE once the final pick
// rolls the season over; route those replies by request id.
const pending = new Map();
let seq = 0;
function sendDraft(type, payload = {}) {
  const id = `draft-gate-${++seq}`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`Timeout waiting for ${type}`)); }, 300000);
    pending.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
    globalThis.self.onmessage({ data: { type, payload, id } });
  });
}

let leagueId;

beforeAll(async () => {
  await loadWorkerModule();
  globalThis.__dynastySoakBroadcast = (msg) => {
    if (msg?.id && pending.has(msg.id) && TERMINAL.has(msg.type)) {
      const done = pending.get(msg.id);
      pending.delete(msg.id);
      done(msg);
    }
  };
  await dispatchWorker(toWorker.INIT);
  const boot = await dispatchWorker(toWorker.NEW_LEAGUE, { teams: DEFAULT_TEAMS, slotKey: 'save_slot_5', options: { year: 2026, rngSeed: 7070, userTeamId: USER, salaryCap: 500 } }, { timeoutMs: 180000 });
  leagueId = payloadOf(boot).activeLeagueId;
  await dispatchWorker(toWorker.LOAD_SAVE, { leagueId });
}, 240000);

afterAll(() => { delete globalThis.__dynastySoakBroadcast; });

const draftProgress = () => {
  const ds = cache.getMeta()?.draftState;
  return ds ? { index: ds.currentPickIndex, total: ds.picks.length } : null;
};
const prospectIds = () => cache.getAllPlayers().filter((p) => p.status === 'draft_eligible').map((p) => String(p.id)).sort();
const draftRows = async (seasonId) => (await Transactions.bySeason(seasonId)).filter((t) => String(t.type).toUpperCase() === 'DRAFT');

/** Make every remaining pick: CPU picks through SIM_DRAFT_PICK, Buffalo's by hand. */
async function finishDraft() {
  for (let guard = 0; guard < 600 && cache.getMeta().phase === 'draft'; guard += 1) {
    const ds = cache.getMeta().draftState;
    expect(ds, 'draft state while drafting').toBeTruthy();
    const pick = ds.picks[ds.currentPickIndex];
    let reply;
    if (pick && Number(pick.teamId) === USER) {
      const best = cache.getAllPlayers().filter((p) => p.status === 'draft_eligible').sort((a, b) => (b.ovr ?? 0) - (a.ovr ?? 0))[0];
      reply = await sendDraft(toWorker.MAKE_DRAFT_PICK, { playerId: best.id });
    } else {
      reply = await sendDraft(toWorker.SIM_DRAFT_PICK, {});
    }
    expect(reply.type, JSON.stringify(payloadOf(reply))).not.toBe(toUI.ERROR);
  }
  expect(cache.getMeta().phase).toBe('preseason');
}

/** Every pick of the class is a real player on the drafting team, and history says so. */
async function assertClassAttributed(seasonId) {
  const rows = await draftRows(seasonId);
  expect(rows.length).toBe(32 * 7);
  const playerIds = rows.map((t) => String(t.details?.playerId ?? t.playerId));
  expect(new Set(playerIds).size, 'no player drafted twice').toBe(rows.length);
  for (const row of rows) {
    const player = cache.getPlayer(row.details?.playerId ?? row.playerId);
    expect(player, `drafted player ${row.details?.playerId} exists`).toBeTruthy();
    expect({ pick: row.details?.overall, teamId: Number(player.teamId), status: player.status })
      .toEqual({ pick: row.details?.overall, teamId: Number(row.teamId), status: 'active' });
  }
  const buffaloRows = rows.filter((t) => Number(t.teamId) === USER);
  expect(buffaloRows.map((t) => t.details?.round).sort()).toEqual([1, 2, 3, 4, 5, 6, 7]);
  const buffaloRoster = new Set(cache.getPlayersByTeam(USER).map((p) => String(p.id)));
  for (const row of buffaloRows) expect(buffaloRoster.has(String(row.details?.playerId ?? row.playerId))).toBe(true);

  const model = payloadOf(await dispatchWorker(toWorker.GET_DRAFT_CLASS, { seasonId })).model;
  expect(model.picks).toHaveLength(32 * 7);
  expect(model.picks.filter((p) => !p.draftTeamAbbr), 'no "—" picks').toEqual([]);
  expect(new Set(model.picks.map((p) => p.draftTeamAbbr)).size, 'all 32 teams in the filter').toBe(32);
  const buffaloPicks = model.picks.filter((p) => p.draftTeamAbbr === 'BUF');
  expect(buffaloPicks).toHaveLength(7);
  for (const pick of buffaloPicks) expect(pick).toMatchObject({ draftTeamId: USER, currentTeamId: USER, currentTeamAbbr: 'BUF' });
  expect(model.teamGrades.some((g) => Number(g.teamId) === USER && g.pickCount === 7)).toBe(true);
}

describe.sequential('draft gate, START_DRAFT replay and attribution', () => {
  it('class 1: refuses to roll over an unstarted or unfinished draft, START_DRAFT replays nothing, every pick is attributed', async () => {
    cache.setMeta({ phase: 'draft', currentWeek: 1 });
    const seasonId = cache.getMeta().currentSeasonId;
    const year = cache.getMeta().year;

    // Uninitialised draft: no rollover.
    await expect(dispatchWorker(toWorker.START_NEW_SEASON)).rejects.toThrow(/draft has not started/);
    expect(cache.getMeta()).toMatchObject({ phase: 'draft', year });

    const started = await sendDraft(toWorker.START_DRAFT);
    expect(started.type).toBe(toUI.DRAFT_STATE);
    const picksJson = JSON.stringify(cache.getMeta().draftState.picks);
    const prospects = prospectIds();
    expect(prospects.length).toBeGreaterThan(224);

    // A START_DRAFT replayed after a UI timeout must not build a second class.
    await sendDraft(toWorker.START_DRAFT);
    expect(JSON.stringify(cache.getMeta().draftState.picks)).toBe(picksJson);
    expect(prospectIds()).toEqual(prospects);

    // CPU picks up to Buffalo's first pick, then replay START_DRAFT again.
    const blocked = await sendDraft(toWorker.SIM_DRAFT_PICK, {});
    expect(blocked.type).toBe(toUI.DRAFT_STATE);
    const progress = draftProgress();
    expect(progress.index).toBeGreaterThan(0);
    expect(Number(cache.getMeta().draftState.picks[progress.index].teamId)).toBe(USER);
    const rowsBefore = (await draftRows(seasonId)).map((t) => String(t.id)).sort();
    expect(rowsBefore).toHaveLength(progress.index);
    const ownersBefore = JSON.stringify(cache.getAllPlayers().map((p) => [p.id, p.teamId, p.status]));
    await sendDraft(toWorker.START_DRAFT);
    expect(draftProgress()).toEqual(progress);
    expect((await draftRows(seasonId)).map((t) => String(t.id)).sort()).toEqual(rowsBefore);
    expect(JSON.stringify(cache.getAllPlayers().map((p) => [p.id, p.teamId, p.status]))).toBe(ownersBefore);

    // Unfinished draft: no rollover.
    await expect(dispatchWorker(toWorker.START_NEW_SEASON)).rejects.toThrow(new RegExp(`not complete \\(${progress.index} of ${progress.total} picks made\\)`));
    expect(cache.getMeta()).toMatchObject({ phase: 'draft', year });

    // Reload mid-draft: START_DRAFT resumes from the last committed pick.
    await dispatchWorker(toWorker.SAVE_NOW);
    await dispatchWorker(toWorker.LOAD_SAVE, { leagueId });
    await sendDraft(toWorker.START_DRAFT);
    expect(draftProgress()).toEqual(progress);
    expect((await draftRows(seasonId)).map((t) => String(t.id)).sort()).toEqual(rowsBefore);

    await finishDraft();
    expect(cache.getMeta().year).toBe(year + 1);
    await assertClassAttributed(seasonId);
  }, 900000);

  it('class 2: the next draft class is attributed the same way, and class 1 still is', async () => {
    const firstSeasonId = (await Transactions.loadRecent(8000)).find((t) => String(t.type).toUpperCase() === 'DRAFT')?.seasonId;
    cache.setMeta({ phase: 'draft', currentWeek: 1 });
    const seasonId = cache.getMeta().currentSeasonId;
    expect(seasonId).not.toBe(firstSeasonId);
    const started = await sendDraft(toWorker.START_DRAFT);
    expect(started.type).toBe(toUI.DRAFT_STATE);
    await finishDraft();
    await assertClassAttributed(seasonId);
    const classes = payloadOf(await dispatchWorker(toWorker.GET_DRAFT_CLASSES)).classes ?? [];
    expect(classes.filter((c) => c.pickCount === 224).length).toBeGreaterThanOrEqual(2);
    for (const c of classes) expect(c.teamIds).toContain(USER);
  }, 900000);
});
