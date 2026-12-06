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
import { Meta, Teams, Transactions } from '../../src/db/index.js';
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

  it('Scenario C — START_DRAFT fails loudly on an ambiguous inventory; legacy ownership records keep their owner', async () => {
    workerErrors.length = 0;
    const leagueId = await bootLeague('save_slot_5', 4613);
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

    const move = (pick, from, to, record) => {
      cache.updateTeam(from, { picks: cache.getTeam(from).picks.filter((pk) => pk.id !== pick.id) });
      cache.updateTeam(to, { picks: [...cache.getTeam(to).picks, record] });
    };
    // (1) Legacy AI-to-AI move: record pushed to the buyer with the engine's
    //     currentTeamId/teamId marker but currentOwner still the seller.
    const stale = pickOf(11, season, 1);
    move(stale, 11, 12, { ...stale, currentTeamId: 12, teamId: 12 });
    // (2) Legacy record with NO currentOwner, held by a team other than its
    //     originalOwner (the AI-to-AI engine keys legacy records by teamId and
    //     never adds currentOwner). The holding team keeps it.
    const bare = pickOf(13, season, 2);
    const { currentOwner: _dropped, ...bareRecord } = bare;
    move(bare, 13, 14, { ...bareRecord, currentTeamId: 14, teamId: 14 });
    expect(cache.getTeam(14).picks.find((pk) => pk.id === bare.id).currentOwner).toBeUndefined();
    // (3) Commissioner reassignment now moves the record like a trade.
    const reassigned = pickOf(15, season, 3);
    cache.setMeta({ commissionerMode: true });
    await dispatchWorker(toWorker.APPLY_COMMISSIONER_ACTIONS, { actions: [{ entityType: 'draftPick', entityId: reassigned.id, value: 16 }] });
    expect(cache.getTeam(15).picks.some((pk) => pk.id === reassigned.id)).toBe(false);
    expect(cache.getTeam(16).picks.find((pk) => pk.id === reassigned.id)).toMatchObject({ currentOwner: 16, originalOwner: 15 });
    // (4) A legacy in-place commissioner edit (record never moved): the
    //     explicit currentOwner wins and the record is moved to it.
    const unmoved = pickOf(17, season, 4);
    cache.updateTeam(17, { picks: cache.getTeam(17).picks.map((pk) => (pk.id === unmoved.id ? { ...pk, currentOwner: 18 } : pk)) });

    const started = await dispatchWorker(toWorker.START_DRAFT, {}, { timeoutMs: 180000 });
    expect(started.type).toBe(toUI.DRAFT_STATE);
    const ds = cache.getMeta().draftState;
    const slotOf = (pk) => ds.picks.find((sl) => String(sl.inventoryPickId) === String(pk.id));
    expect(slotOf(stale)).toMatchObject({ teamId: 12, originalTeamId: 11, isTraded: true, round: 1 });
    expect(slotOf(bare)).toMatchObject({ teamId: 14, originalTeamId: 13, isTraded: true, round: 2 });
    expect(slotOf(reassigned)).toMatchObject({ teamId: 16, originalTeamId: 15, isTraded: true, round: 3 });
    expect(slotOf(unmoved)).toMatchObject({ teamId: 18, originalTeamId: 17, isTraded: true, round: 4 });
    expect(ds.inventoryAudit.ownerFieldRepairs).toEqual(expect.arrayContaining([
      { pickId: String(stale.id), holderTeamId: 12, currentOwner: 11, reason: 'stale_current_owner', resolvedOwner: 12 },
      { pickId: String(bare.id), holderTeamId: 14, currentOwner: null, reason: 'missing_current_owner', resolvedOwner: 14 },
      { pickId: String(unmoved.id), holderTeamId: 17, currentOwner: 18, reason: 'unmoved_owner_reassignment', resolvedOwner: 18 },
    ]));
    expect(ds.inventoryAudit.ownerFieldRepairs).toHaveLength(3);
    expectBoardMatchesInventory(seasonInventory(season), ds.picks);

    // The repairs are persisted: after a reload the holders still own them.
    await dispatchWorker(toWorker.SAVE_NOW);
    await dispatchWorker(toWorker.LOAD_SAVE, { leagueId });
    const ownerOf = (pk) => cache.getAllTeams().filter((t) => t.picks.some((r) => r.id === pk.id))
      .map((t) => [t.id, t.picks.find((r) => r.id === pk.id).currentOwner]);
    expect(ownerOf(stale)).toEqual([[12, 12]]);
    expect(ownerOf(bare)).toEqual([[14, 14]]);
    expect(ownerOf(reassigned)).toEqual([[16, 16]]);
    expect(ownerOf(unmoved)).toEqual([[18, 18]]);
    expect(slotOf(bare)).toMatchObject({ teamId: 14 });
    expect(cache.getMeta().draftState.picks.find((sl) => String(sl.inventoryPickId) === String(bare.id))).toMatchObject({ teamId: 14, originalTeamId: 13 });
    expect(workerErrors).toEqual([]);
  }, 600000);

  it('Scenario D — a failed START_DRAFT with eligible compensatory awards changes nothing; a valid retry awards them once', async () => {
    workerErrors.length = 0;
    await bootLeague('save_slot_4', 5719);
    const season = Number(cache.getMeta().year);
    // Two qualifying departures from team 3 (no offsetting signing) are
    // eligible for compensatory picks that START_DRAFT will award.
    const movement = (playerId, aav, years, ovr) => ({
      id: `comp-move-${playerId}`, playerId, playerName: `Departed ${playerId}`, pos: 'WR',
      prevTeamId: 3, newTeamId: 8, aav, years, ovrAtDeparture: ovr,
      contract: { yearsTotal: years, years, baseAnnual: aav, signingBonus: 0 },
      qualifying: true, externalSigning: true, compSeason: season,
    });
    cache.setMeta({
      phase: 'draft',
      draftState: null,
      offseasonFaMovements: [movement('dep-a', 20, 4, 85), movement('dep-b', 3, 2, 70)],
      compPicksGeneratedForSeason: [],
      compPickAwardsHistory: [],
    });
    // Invalid inventory: a duplicate regular round-2 pick originating from team 5.
    cache.updateTeam(9, { picks: [...cache.getTeam(9).picks, { id: 'dup-r2-5', season, round: 2, originalOwner: 5, currentOwner: 9, isCompensatory: false }] });
    await dispatchWorker(toWorker.SAVE_NOW);

    const capture = async () => JSON.parse(JSON.stringify({
      cachePicks: cache.getAllTeams().map((t) => [t.id, t.picks]).sort((a, b) => a[0] - b[0]),
      dbPicks: (await Teams.loadAll()).map((t) => [t.id, t.picks]).sort((a, b) => a[0] - b[0]),
      cacheComp: [cache.getMeta().compPicksGeneratedForSeason ?? null, cache.getMeta().compPickAwardsHistory ?? null],
      dbComp: await Meta.load().then((m) => [m?.compPicksGeneratedForSeason ?? null, m?.compPickAwardsHistory ?? null]),
      cacheDraftState: cache.getMeta().draftState ?? null,
      dbDraftState: (await Meta.load())?.draftState ?? null,
      prospects: cache.getAllPlayers().filter((p) => p.status === 'draft_eligible').length,
      cachePlayers: cache.getAllPlayers().length,
    }));
    const before = await capture();
    expect(before.cacheComp).toEqual([[], []]);

    await expect(dispatchWorker(toWorker.START_DRAFT, {}, { timeoutMs: 180000 })).rejects.toThrow(/round 2 pick originating from team 5 exists twice/);
    expect(await capture()).toEqual(before);
    await dispatchWorker(toWorker.SAVE_NOW);
    expect(await capture()).toEqual(before);
    // Retrying while still invalid changes nothing either.
    await expect(dispatchWorker(toWorker.START_DRAFT, {}, { timeoutMs: 180000 })).rejects.toThrow(/exists twice/);
    expect(await capture()).toEqual(before);

    // Fix the inventory: the retry awards the compensatory picks exactly once.
    cache.updateTeam(9, { picks: cache.getTeam(9).picks.filter((pk) => pk.id !== 'dup-r2-5') });
    const started = await dispatchWorker(toWorker.START_DRAFT, {}, { timeoutMs: 180000 });
    expect(started.type).toBe(toUI.DRAFT_STATE);
    const meta = cache.getMeta();
    expect(meta.compPicksGeneratedForSeason).toEqual([season]);
    expect(meta.compPickAwardsHistory).toHaveLength(1);
    const awards = meta.compPickAwardsHistory[0].awards;
    expect(awards.map((a) => [a.teamId, a.round, a.playerName])).toEqual([[3, 5, 'Departed dep-a'], [3, 7, 'Departed dep-b']]);
    const comps = cache.getTeam(3).picks.filter((pk) => pk.isCompensatory && Number(pk.season) === season);
    expect(comps.map((pk) => pk.id).sort()).toEqual(awards.map((a) => a.pickId).sort());
    const ds = meta.draftState;
    expect(ds.inventoryAudit).toMatchObject({ compensatoryAwardCount: 2, compensatoryCount: 2 });
    for (const award of awards) {
      const slot = ds.picks.find((sl) => String(sl.inventoryPickId) === String(award.pickId));
      expect(slot).toMatchObject({ isCompensatory: true, round: award.round, teamId: 3, originalTeamId: 3, compensatoryForName: award.playerName });
      // Placed after every regular pick of its round.
      const roundSlots = ds.picks.filter((sl) => sl.round === award.round);
      expect(roundSlots.slice(0, 32).every((sl) => !sl.isCompensatory)).toBe(true);
      expect(roundSlots.indexOf(slot)).toBeGreaterThanOrEqual(32);
    }
    expectBoardMatchesInventory(seasonInventory(season), ds.picks);
    expect(ds.picks).toHaveLength(226);

    // Idempotent: another START_DRAFT neither re-awards nor rebuilds.
    const again = await dispatchWorker(toWorker.START_DRAFT, {}, { timeoutMs: 180000 });
    expect(again.type).toBe(toUI.DRAFT_STATE);
    expect(cache.getMeta().compPickAwardsHistory).toHaveLength(1);
    expect(cache.getTeam(3).picks.filter((pk) => pk.isCompensatory && Number(pk.season) === season)).toHaveLength(2);
    expect(cache.getMeta().draftState.picks).toHaveLength(226);
    expect(workerErrors).toEqual([]);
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
