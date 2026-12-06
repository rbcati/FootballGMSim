/**
 * PR 2 — the draft board honours traded picks.
 *
 * The board used to be built from the draft order alone: every slot drafted
 * for the team whose standing set it, so a pick traded before the draft was
 * still used by (and credited to) the team that traded it away. The board is
 * now built from the league pick inventory (team.picks), keyed by each pick's
 * canonical id, and drafts for the pick's currentOwner.
 *
 * Scenario A drives the interactive path (START_DRAFT → SIM_DRAFT_PICK to the
 * user's slot → MAKE_DRAFT_PICK); Scenario B the automated Sim to Season path
 * with no manual pick. Both end with SAVE_NOW → LOAD_SAVE and check the
 * roster, Draft History and pick-time identity (D10) of the traded pick.
 */
import 'fake-indexeddb/auto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadWorkerModule, dispatchWorker } from '../../src/testSupport/dynastySoakRunner.js';
import { cache } from '../../src/db/cache.js';
import { Meta, Transactions } from '../../src/db/index.js';
import { DEFAULT_TEAMS } from '../../src/data/default-teams.js';
import { toWorker, toUI } from '../../src/worker/protocol.js';

const USER = 0;
const payloadOf = (msg) => (msg?.payload?._jsonPayload ? JSON.parse(msg.payload._jsonPayload) : msg?.payload);
const workerErrors = [];

beforeAll(async () => {
  await loadWorkerModule();
  globalThis.__dynastySoakBroadcast = (msg) => {
    if (msg?.type === toUI.ERROR) workerErrors.push(String(msg.payload?.message ?? ''));
  };
  await dispatchWorker(toWorker.INIT);
}, 240000);

afterAll(() => {
  delete globalThis.__dynastySoakBroadcast;
  delete globalThis.__FOOTBALL_GM_LITE_BATCH_SIM__;
});

async function bootLeague(slotKey, rngSeed) {
  const boot = await dispatchWorker(
    toWorker.NEW_LEAGUE,
    { teams: DEFAULT_TEAMS, slotKey, options: { year: 2026, rngSeed, userTeamId: USER, salaryCap: 500 } },
    { timeoutMs: 180000 },
  );
  const leagueId = payloadOf(boot).activeLeagueId;
  await dispatchWorker(toWorker.LOAD_SAVE, { leagueId });
  return leagueId;
}

/** Every inventory record for `season` within the draft's rounds, by id. */
function seasonInventory(season, rounds = 7) {
  const out = new Map();
  for (const team of cache.getAllTeams()) {
    for (const pk of team.picks ?? []) {
      if (Number(pk.season) !== Number(season) || Number(pk.round) < 1 || Number(pk.round) > rounds) continue;
      expect(out.has(String(pk.id)), `pick ${pk.id} held twice`).toBe(false);
      out.set(String(pk.id), { ...pk, holder: team.id });
    }
  }
  return out;
}

function pickOf(teamId, season, round) {
  return (cache.getTeam(teamId).picks ?? []).find((pk) =>
    Number(pk.season) === Number(season) && Number(pk.round) === round && Number(pk.originalOwner) === Number(teamId) && !pk.isCompensatory);
}

/**
 * The user buys `fromTeamId`'s round-1 pick for `season` with a deliberately
 * generous package, so the AI accepts through the ordinary TRADE_OFFER path.
 */
async function buyFirstRounder(fromTeamId, season) {
  const target = pickOf(fromTeamId, season, 1);
  expect(target, `team ${fromTeamId} holds its ${season} R1`).toBeTruthy();
  const give = [
    pickOf(USER, season, 2), pickOf(USER, season, 3), pickOf(USER, season, 4),
    pickOf(USER, season + 1, 1), pickOf(USER, season + 1, 2), pickOf(USER, season + 2, 1),
  ].filter(Boolean);
  expect(give.length).toBeGreaterThanOrEqual(5);
  const reply = await dispatchWorker(toWorker.TRADE_OFFER, {
    fromTeamId: USER,
    toTeamId: fromTeamId,
    offering: { playerIds: [], pickIds: give.map((pk) => pk.id) },
    receiving: { playerIds: [], pickIds: [target.id] },
  });
  expect(payloadOf(reply).accepted, JSON.stringify(payloadOf(reply))).toBe(true);
  return { pickId: String(target.id), originalTeamId: fromTeamId, gaveIds: give.map((pk) => String(pk.id)) };
}

/** Trade bookkeeping: the bought pick moved, by id, with currentOwner rewritten. */
function expectTradedInventory(trade, season) {
  const userPicks = cache.getTeam(USER).picks;
  const bought = userPicks.find((pk) => String(pk.id) === trade.pickId);
  expect(bought).toMatchObject({ currentOwner: USER, originalOwner: trade.originalTeamId, round: 1, season });
  expect(cache.getTeam(trade.originalTeamId).picks.some((pk) => String(pk.id) === trade.pickId)).toBe(false);
  for (const gaveId of trade.gaveIds) {
    const moved = cache.getTeam(trade.originalTeamId).picks.find((pk) => String(pk.id) === gaveId);
    expect(moved?.currentOwner, `given pick ${gaveId}`).toBe(trade.originalTeamId);
  }
  // The user now holds two picks in the same round (its own and the bought one).
  const userR1 = userPicks.filter((pk) => Number(pk.season) === season && Number(pk.round) === 1);
  expect(userR1.map((pk) => Number(pk.originalOwner)).sort((a, b) => a - b)).toEqual([USER, trade.originalTeamId].sort((a, b) => a - b));
}

/** 1:1 bijection between the pre-draft inventory and the initialized board. */
function expectBoardMatchesInventory(inventory, slots) {
  expect(slots.length).toBe(inventory.size);
  const seen = new Set();
  for (const slot of slots) {
    const id = String(slot.inventoryPickId);
    expect(String(slot.id)).toBe(slot.isCompensatory ? id : `${slot.season}-${slot.round}-${slot.originalTeamId}-${slot.pickInRound}`);
    expect(seen.has(id), `slot id ${id} used twice`).toBe(false);
    seen.add(id);
    const rec = inventory.get(id);
    expect(rec, `slot ${id} maps to an inventory pick`).toBeTruthy();
    expect(slot.teamId).toBe(rec.currentOwner ?? rec.originalOwner);
    expect(slot.teamId).toBe(rec.holder);
    expect(slot.originalTeamId).toBe(rec.originalOwner ?? rec.currentOwner);
    expect(Number(slot.round)).toBe(Number(rec.round));
  }
  for (const id of inventory.keys()) expect(seen.has(id), `inventory pick ${id} has a slot`).toBe(true);
  slots.forEach((slot, i) => expect(slot.overall).toBe(i + 1));
}

/**
 * After reload: the traded pick's player is on the buyer's roster, credited to
 * the buyer in Draft History with the seller as provenance, and every DRAFT row
 * names the player it actually selected (D10).
 */
async function expectTradedPickAttribution({ trade, seasonId, draftYear }) {
  const rows = (await Transactions.bySeason(seasonId)).filter((tx) => String(tx.type).toUpperCase() === 'DRAFT');
  expect(rows.length).toBeGreaterThan(0);
  const tradedRows = rows.filter((tx) => String(tx.details?.pickId) === trade.pickId);
  expect(tradedRows).toHaveLength(1);
  const row = tradedRows[0];
  expect(Number(row.teamId)).toBe(USER);
  expect(Number(row.details.originalTeamId)).toBe(trade.originalTeamId);
  expect(Number(row.details.round)).toBe(1);

  const player = cache.getPlayer(row.playerId);
  expect(player, 'traded-pick player exists after reload').toBeTruthy();
  expect(player.name).toBe(row.playerName);
  expect(player.pos).toBe(row.playerPos);
  expect(Number(player.teamId)).toBe(USER);
  expect(Number(player.teamId)).not.toBe(trade.originalTeamId);
  expect(player.status).not.toBe('draft_eligible');
  expect(cache.getPlayersByTeam(USER).some((p) => String(p.id) === String(player.id))).toBe(true);
  expect(cache.getPlayersByTeam(trade.originalTeamId).some((p) => String(p.id) === String(player.id))).toBe(false);
  expect(player).toMatchObject({
    draftYear,
    draftRound: 1,
    draftTeamId: USER,
    draftOriginalTeamId: trade.originalTeamId,
    draftPickId: trade.pickId,
    draftOverall: Number(row.details.overall),
  });

  // D10 across the whole class: each row's id, name and team are the selection.
  const ids = new Set();
  for (const tx of rows) {
    const pid = String(tx.details?.playerId ?? tx.playerId);
    expect(ids.has(pid), `player ${pid} drafted twice`).toBe(false);
    ids.add(pid);
    const p = cache.getPlayer(tx.details?.playerId ?? tx.playerId);
    if (!p) continue; // retired/cut records are not part of this check
    expect(p.name, `row #${tx.details?.overall}`).toBe(tx.playerName);
    expect(String(p.draftTeamId), `row #${tx.details?.overall}`).toBe(String(tx.teamId));
    expect(String(p.draftPickId), `row #${tx.details?.overall}`).toBe(String(tx.details.pickId));
  }

  // Draft History model (GET_DRAFT_CLASS) shows the buyer with "via" seller.
  const cls = await dispatchWorker(toWorker.GET_DRAFT_CLASS, { seasonId });
  const model = payloadOf(cls)?.model;
  const histPick = (model?.picks ?? []).find((pk) => String(pk.playerId) === String(player.id));
  expect(histPick).toMatchObject({ draftTeamId: USER, viaTeamId: trade.originalTeamId, playerName: player.name, pickId: trade.pickId });
  expect(histPick.viaTeamAbbr).toBe(cache.getTeam(trade.originalTeamId).abbr);
}

describe.sequential('draft board honours traded pick ownership', () => {
  it('Scenario A — interactive MAKE_DRAFT_PICK drafts a traded pick for its current owner', async () => {
    workerErrors.length = 0;
    const leagueId = await bootLeague('save_slot_6', 2402);
    const season = Number(cache.getMeta().year);
    const SELLER = 9;
    cache.setMeta({ phase: 'draft', draftState: null });
    const trade = await buyFirstRounder(SELLER, season);
    expectTradedInventory(trade, season);

    const preDraftInventory = seasonInventory(season);
    const started = await dispatchWorker(toWorker.START_DRAFT, {}, { timeoutMs: 180000 });
    expect(started.type).toBe(toUI.DRAFT_STATE);
    const ds = cache.getMeta().draftState;
    expectBoardMatchesInventory(preDraftInventory, ds.picks);
    expect(ds.inventoryAudit).toMatchObject({ slotCount: preDraftInventory.size, voided: [], generatedPickCount: 0 });

    const tradedSlot = ds.picks.find((s) => String(s.inventoryPickId) === trade.pickId);
    expect(tradedSlot).toMatchObject({ teamId: USER, currentOwner: USER, originalTeamId: SELLER, round: 1, isTraded: true });
    const userRound1 = ds.picks.filter((s) => s.round === 1 && s.teamId === USER);
    expect(userRound1).toHaveLength(2);
    expect(ds.picks.filter((s) => s.round === 1 && s.teamId === SELLER)).toHaveLength(0);
    // Picks the user traded away draft for the seller now.
    for (const gaveId of trade.gaveIds) {
      const slot = ds.picks.find((s) => String(s.inventoryPickId) === gaveId);
      if (slot) expect(slot).toMatchObject({ teamId: SELLER, originalTeamId: USER });
    }
    // The draft room shows the provenance.
    const view = payloadOf(started);
    const upcoming = [...(view.upcomingPicks ?? []), view.currentPick].filter(Boolean)
      .find((pk) => Number(pk.overall) === tradedSlot.overall);
    if (upcoming) expect(upcoming).toMatchObject({ teamId: USER, originalTeamId: SELLER, originalTeamAbbr: cache.getTeam(SELLER).abbr });

    // Run the draft to the traded slot; the user makes its own picks by hand.
    let chosen = null;
    for (let guard = 0; guard < 300 && !chosen; guard++) {
      const live = cache.getMeta().draftState;
      const slot = live.picks[live.currentPickIndex];
      expect(slot, 'draft reached the traded slot').toBeTruthy();
      if (slot.teamId !== USER) {
        await dispatchWorker(toWorker.SIM_DRAFT_PICK, {}, { timeoutMs: 180000 });
        continue;
      }
      const prospect = cache.getAllPlayers()
        .filter((p) => p.status === 'draft_eligible')
        .sort((a, b) => (b.ovr ?? 0) - (a.ovr ?? 0))[0];
      const res = await dispatchWorker(toWorker.MAKE_DRAFT_PICK, { playerId: prospect.id }, { timeoutMs: 180000 });
      expect(res.type).toBe(toUI.DRAFT_STATE);
      if (String(slot.inventoryPickId) === trade.pickId) chosen = { id: prospect.id, name: prospect.name };
    }
    expect(chosen).toBeTruthy();
    const made = cache.getMeta().draftState.picks.find((s) => String(s.inventoryPickId) === trade.pickId);
    expect(made).toMatchObject({ teamId: USER, originalTeamId: SELLER, playerId: chosen.id, playerName: chosen.name });
    expect(cache.getPlayer(chosen.id)).toMatchObject({ teamId: USER, draftTeamId: USER, draftOriginalTeamId: SELLER });

    const seasonId = cache.getMeta().currentSeasonId;
    await dispatchWorker(toWorker.SAVE_NOW);
    expect((await Meta.load())?.draftState?.picks?.find((s) => String(s.inventoryPickId) === trade.pickId)?.playerId).toBe(chosen.id);
    await dispatchWorker(toWorker.LOAD_SAVE, { leagueId });
    expect(cache.getMeta().phase).toBe('draft');
    const reloaded = cache.getMeta().draftState;
    expect(reloaded.picks.find((s) => String(s.inventoryPickId) === trade.pickId)).toMatchObject({ teamId: USER, originalTeamId: SELLER, playerId: chosen.id, playerName: chosen.name });
    expect(cache.getTeam(USER).picks.find((pk) => String(pk.id) === trade.pickId)).toMatchObject({ currentOwner: USER, originalOwner: SELLER });
    await expectTradedPickAttribution({ trade, seasonId, draftYear: season });
    expect(workerErrors).toEqual([]);
  }, 900000);

  it('Scenario C — START_DRAFT fails loudly on an ambiguous inventory and re-owns legacy AI-to-AI records', async () => {
    workerErrors.length = 0;
    await bootLeague('save_slot_5', 4613);
    const season = Number(cache.getMeta().year);
    cache.setMeta({ phase: 'draft', draftState: null });
    const prospectsBefore = cache.getAllPlayers().filter((p) => p.status === 'draft_eligible').length;

    // A second round-1 record originating from team 4 makes slot (R1, team 4)
    // ambiguous: the draft must refuse to start rather than pick one.
    const intruder = { id: 'ambiguous-r1', season, round: 1, originalOwner: 4, currentOwner: 6, isCompensatory: false };
    cache.updateTeam(6, { picks: [...cache.getTeam(6).picks, intruder] });
    await expect(dispatchWorker(toWorker.START_DRAFT, {}, { timeoutMs: 180000 })).rejects.toThrow(/round 1 pick originating from team 4 exists twice/);
    expect(cache.getMeta().draftState ?? null).toBeNull();
    expect(cache.getAllPlayers().filter((p) => p.status === 'draft_eligible').length).toBe(prospectsBefore);
    cache.updateTeam(6, { picks: cache.getTeam(6).picks.filter((pk) => pk.id !== 'ambiguous-r1') });

    // Older saves: the AI-to-AI path moved records without rewriting
    // currentOwner. The holder (where every trade path puts the record) wins.
    const moved = pickOf(11, season, 1);
    cache.updateTeam(11, { picks: cache.getTeam(11).picks.filter((pk) => pk.id !== moved.id) });
    cache.updateTeam(12, { picks: [...cache.getTeam(12).picks, { ...moved }] });
    expect(moved.currentOwner).toBe(11);
    const started = await dispatchWorker(toWorker.START_DRAFT, {}, { timeoutMs: 180000 });
    expect(started.type).toBe(toUI.DRAFT_STATE);
    const ds = cache.getMeta().draftState;
    expect(ds.picks.find((sl) => String(sl.inventoryPickId) === String(moved.id))).toMatchObject({ teamId: 12, originalTeamId: 11, isTraded: true });
    expect(ds.inventoryAudit.ownerFieldRepairs).toEqual([{ pickId: String(moved.id), holderTeamId: 12, currentOwner: 11 }]);
    expect(cache.getTeam(12).picks.find((pk) => pk.id === moved.id).currentOwner).toBe(12);
    expectBoardMatchesInventory(seasonInventory(season), ds.picks);
  }, 600000);

  it('Scenario B — Sim to Season auto-draft credits the traded pick to its current owner', async () => {
    workerErrors.length = 0;
    const leagueId = await bootLeague('save_slot_7', 3507);
    cache.setMeta({ phase: 'offseason_resign' });
    await dispatchWorker(toWorker.ADVANCE_OFFSEASON, {}, { timeoutMs: 180000 });
    const season = Number(cache.getMeta().year);
    const SELLER = 21;
    const trade = await buyFirstRounder(SELLER, season);
    expectTradedInventory(trade, season);
    const preDraftInventory = seasonInventory(season);
    const seasonId = cache.getMeta().currentSeasonId;

    // Lite batch mode (as in the other Sim to Season worker tests) only for the
    // batch itself; SAVE_NOW below is a real, unforced flush again.
    globalThis.__FOOTBALL_GM_LITE_BATCH_SIM__ = true;
    let done;
    try {
      done = await dispatchWorker(toWorker.SIM_TO_PHASE, { targetPhase: 'preseason' }, { timeoutMs: 900000 });
    } finally {
      delete globalThis.__FOOTBALL_GM_LITE_BATCH_SIM__;
    }
    expect(done.type).toBe(toUI.FULL_STATE);
    expect(cache.getMeta()).toMatchObject({ phase: 'preseason', year: season + 1 });

    // Every pre-draft inventory pick was used exactly once, by its owner (comp
    // picks awarded at draft start are the only additions).
    const rows = (await Transactions.bySeason(seasonId)).filter((tx) => String(tx.type).toUpperCase() === 'DRAFT');
    const rowByPick = new Map(rows.map((tx) => [String(tx.details?.pickId), tx]));
    expect(rowByPick.size).toBe(rows.length);
    for (const [pickId, rec] of preDraftInventory) {
      const tx = rowByPick.get(pickId);
      expect(tx, `inventory pick ${pickId} was used`).toBeTruthy();
      expect(Number(tx.teamId), `pick ${pickId} drafted by its owner`).toBe(Number(rec.currentOwner));
      expect(Number(tx.details.originalTeamId)).toBe(Number(rec.originalOwner));
    }
    for (const tx of rows) {
      if (!preDraftInventory.has(String(tx.details?.pickId))) expect(tx.details.isCompensatory, `row ${tx.details?.pickId}`).toBe(true);
    }
    expect(cache.getMeta().lastDraftReconciliation?.violations ?? []).toEqual([]);

    await dispatchWorker(toWorker.SAVE_NOW);
    expect(await Meta.load()).toMatchObject({ phase: 'preseason', year: season + 1 });
    await dispatchWorker(toWorker.LOAD_SAVE, { leagueId });
    expect(cache.getMeta()).toMatchObject({ phase: 'preseason', year: season + 1 });
    await expectTradedPickAttribution({ trade, seasonId, draftYear: season });
    expect(workerErrors).toEqual([]);
  }, 1500000);
});
