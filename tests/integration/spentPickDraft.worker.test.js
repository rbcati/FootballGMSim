/**
 * PR B — draft picks become untradable once used, and a whole class becomes
 * past-season history at rollover, while staying in team.picks.
 *
 * Through the real worker: during the draft a used pick is rejected
 * (used_in_draft) while an unmade current-draft pick still trades and moves
 * its board slot with it; ACCEPT_DRAFT_TRADE moves each swapped slot's
 * inventory record exactly once; after the final pick rolls the season over,
 * every record of that class is rejected as past_season, is still held, is
 * flagged untradable in the view state, and Draft History is unchanged — all
 * of it across SAVE_NOW → LOAD_SAVE.
 */
import 'fake-indexeddb/auto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadWorkerModule, dispatchWorker } from '../../src/testSupport/dynastySoakRunner.js';
import { cache } from '../../src/db/cache.js';
import { DEFAULT_TEAMS } from '../../src/data/default-teams.js';
import { toWorker, toUI } from '../../src/worker/protocol.js';

const USER = 0;
const payloadOf = (msg) => (msg?.payload?._jsonPayload ? JSON.parse(msg.payload._jsonPayload) : msg?.payload);
const TERMINAL = new Set([toUI.DRAFT_STATE, toUI.FULL_STATE, toUI.DRAFT_TRADE_RESULT, toUI.ERROR]);

const pending = new Map();
let seq = 0;
function sendDraft(type, payload = {}) {
  const id = `spent-draft-${++seq}`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`Timeout waiting for ${type}`)); }, 300000);
    pending.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
    globalThis.self.onmessage({ data: { type, payload, id } });
  });
}

let leagueId;
let DRAFT_YEAR;
let draftSeasonId;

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
  const boot = await dispatchWorker(toWorker.NEW_LEAGUE, { teams: DEFAULT_TEAMS, slotKey: 'save_slot_7', options: { year: 2026, rngSeed: 5151, userTeamId: USER, salaryCap: 500 } }, { timeoutMs: 180000 });
  leagueId = payloadOf(boot).activeLeagueId;
  await dispatchWorker(toWorker.LOAD_SAVE, { leagueId });
  DRAFT_YEAR = Number(cache.getMeta().year);
}, 240000);

afterAll(() => { delete globalThis.__dynastySoakBroadcast; });

/** Every inventory record of `season`, by id; fails if any id is held twice. */
function seasonInventory(season) {
  const out = new Map();
  for (const team of cache.getAllTeams()) {
    for (const pk of team.picks ?? []) {
      if (Number(pk.season ?? pk.year) !== Number(season)) continue;
      expect(out.has(String(pk.id)), `pick ${pk.id} held twice`).toBe(false);
      out.set(String(pk.id), { ...pk, holder: team.id });
    }
  }
  return out;
}
const holderOf = (pickId) => seasonInventory(DRAFT_YEAR).get(String(pickId))?.holder;
const pickOf = (teamId, season, round) => (cache.getTeam(teamId).picks ?? []).find((pk) =>
  Number(pk.season) === season && Number(pk.round) === round && Number(pk.originalOwner) === teamId && !pk.isCompensatory);
const slots = () => cache.getMeta().draftState.picks;
const slotFor = (pickId) => slots().find((s) => String(s.inventoryPickId) === String(pickId));

async function offer(fromTeamId, toTeamId, offeringPickIds, receivingPickIds) {
  return payloadOf(await dispatchWorker(toWorker.TRADE_OFFER, {
    fromTeamId, toTeamId,
    offering: { playerIds: [], pickIds: offeringPickIds },
    receiving: { playerIds: [], pickIds: receivingPickIds },
  }));
}

async function finishDraft() {
  for (let guard = 0; guard < 700 && cache.getMeta().phase === 'draft'; guard += 1) {
    const ds = cache.getMeta().draftState;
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

describe.sequential('draft picks become untradable once used, and at rollover', () => {
  let classIds;

  it('mid-draft: a used pick is rejected; an unmade current-draft pick still trades and its slot follows', async () => {
    cache.setMeta({ phase: 'draft', currentWeek: 1 });
    draftSeasonId = cache.getMeta().currentSeasonId;
    const started = await sendDraft(toWorker.START_DRAFT);
    expect(started.type).toBe(toUI.DRAFT_STATE);
    classIds = [...seasonInventory(DRAFT_YEAR).keys()];
    expect(classIds.length).toBeGreaterThanOrEqual(32 * 7);

    // The draft view exposes each slot's real inventory id (the trade-up target).
    const view = payloadOf(started);
    expect(view.currentPick.inventoryPickId).toBe(slots()[0].inventoryPickId);
    expect(view.upcomingPicks.every((pk) => pk.inventoryPickId != null)).toBe(true);

    // CPU picks up to the user's slot.
    const toUser = await sendDraft(toWorker.SIM_DRAFT_PICK, {});
    expect(toUser.type).toBe(toUI.DRAFT_STATE);
    const { currentPickIndex } = cache.getMeta().draftState;
    expect(currentPickIndex).toBeGreaterThan(0);

    const used = slots()[0];
    expect(used.playerId).toBeTruthy();
    const usedHolder = holderOf(used.inventoryPickId);
    expect(usedHolder).not.toBe(USER);
    const usedReply = await offer(USER, usedHolder, [pickOf(USER, DRAFT_YEAR + 1, 1).id], [used.inventoryPickId]);
    expect(usedReply).toMatchObject({ accepted: false, rejectionType: 'invalid_pick', pickId: String(used.inventoryPickId) });
    expect(usedReply.reason).toMatch(/already been used in this draft/);
    expect(holderOf(used.inventoryPickId)).toBe(usedHolder);

    // An unmade round-5 slot of a CPU team still trades, and the board follows.
    const later = slots().find((s, i) => i > currentPickIndex && !s.playerId && Number(s.round) === 5 && Number(s.teamId) !== USER);
    const seller = Number(later.teamId);
    const give = [pickOf(USER, DRAFT_YEAR + 1, 1).id, pickOf(USER, DRAFT_YEAR + 1, 2).id];
    const bought = await offer(USER, seller, give, [later.inventoryPickId]);
    expect(bought.accepted, JSON.stringify(bought)).toBe(true);
    expect(holderOf(later.inventoryPickId)).toBe(USER);
    expect(slotFor(later.inventoryPickId)).toMatchObject({ teamId: USER, currentOwner: USER });
  }, 300000);

  it('ACCEPT_DRAFT_TRADE moves each swapped slot with its inventory record exactly once', async () => {
    const ds = cache.getMeta().draftState;
    const current = ds.picks[ds.currentPickIndex];
    expect(Number(current.teamId)).toBe(USER);
    const aiSlot = ds.picks.find((s, i) => i > ds.currentPickIndex && !s.playerId && Number(s.teamId) !== USER);
    const aiTeamId = Number(aiSlot.teamId);
    const before = seasonInventory(DRAFT_YEAR).size;

    const reply = await sendDraft(toWorker.ACCEPT_DRAFT_TRADE, { proposal: { aiTeamId, aiPickOverall: aiSlot.overall } });
    expect(reply.type).toBe(toUI.DRAFT_TRADE_RESULT);
    expect(payloadOf(reply).accepted).toBe(true);

    const after = seasonInventory(DRAFT_YEAR); // asserts no id is held twice
    expect(after.size).toBe(before);
    expect(after.get(String(current.inventoryPickId)).holder).toBe(aiTeamId);
    expect(after.get(String(aiSlot.inventoryPickId)).holder).toBe(USER);
    expect(slotFor(current.inventoryPickId).teamId).toBe(aiTeamId);
    expect(slotFor(aiSlot.inventoryPickId).teamId).toBe(USER);
    // Every unused slot agrees with the inventory about who holds its pick.
    for (const slot of slots().filter((s) => !s.playerId)) expect(after.get(String(slot.inventoryPickId))?.holder).toBe(Number(slot.teamId));
  }, 120000);

  it('after the final pick rolls the season over, the whole class is history: held, untradable, and persisted', async () => {
    await finishDraft();
    expect(Number(cache.getMeta().year)).toBe(DRAFT_YEAR + 1);
    expect(cache.getMeta().draftState ?? null).toBeNull();

    // Spent picks stay in team.picks (no inventory loss at rollover).
    const history = seasonInventory(DRAFT_YEAR);
    expect([...history.keys()].sort()).toEqual([...classIds].sort());

    const userSpent = [...history.values()].find((pk) => pk.holder === USER);
    const aiSpent = [...history.values()].find((pk) => pk.holder !== USER);
    const userFuture = pickOf(USER, DRAFT_YEAR + 2, 3);
    expect((await offer(USER, aiSpent.holder, [userSpent.id], []))).toMatchObject({ accepted: false, rejectionType: 'invalid_pick', pickId: String(userSpent.id) });
    expect((await offer(USER, aiSpent.holder, [userFuture.id], [aiSpent.id]))).toMatchObject({ accepted: false, rejectionType: 'invalid_pick', pickId: String(aiSpent.id) });

    const model = payloadOf(await dispatchWorker(toWorker.GET_DRAFT_CLASS, { seasonId: draftSeasonId })).model;
    expect(model.picks.length).toBe(classIds.length);

    await dispatchWorker(toWorker.SAVE_NOW);
    const reloaded = payloadOf(await dispatchWorker(toWorker.LOAD_SAVE, { leagueId }));
    expect([...seasonInventory(DRAFT_YEAR).keys()].sort()).toEqual([...classIds].sort());
    for (const team of reloaded.teams) {
      for (const pk of team.picks) {
        if (Number(pk.season) === DRAFT_YEAR) expect(pk, `${pk.id}`).toMatchObject({ tradable: false, untradableReason: 'past_season' });
        else if (Number(pk.season) > DRAFT_YEAR) expect(pk, `${pk.id}`).toMatchObject({ tradable: true, untradableReason: null });
      }
    }
    expect((await offer(USER, aiSpent.holder, [userSpent.id], []))).toMatchObject({ accepted: false, rejectionType: 'invalid_pick' });

    // Draft History is self-contained: blocking spent picks changes nothing there.
    const reloadedModel = payloadOf(await dispatchWorker(toWorker.GET_DRAFT_CLASS, { seasonId: draftSeasonId })).model;
    expect(JSON.stringify(reloadedModel.picks)).toBe(JSON.stringify(model.picks));
  }, 900000);
});
