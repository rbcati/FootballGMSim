/**
 * Pick ownership reaches the UI without a reload.
 *
 * The UI never reads the worker cache: it keeps the FULL_STATE view and patches
 * it with each STATE_UPDATE delta (applyLeagueDelta). This test keeps the same
 * mirror and checks it after every pick-only change: a trade, a commissioner
 * reassignment and a compensatory award. It then checks the draft board, Draft
 * History and save/reload against the receiving team.
 *
 * "Upcoming picks" counts the picks a team owns for the next draft. The
 * season-Y draft runs inside league year Y (the year rolls only after it), so
 * the upcoming draft is `league.year`; a later-season pick must not move it.
 * Ownership uses PR #1816's inventory rules (applyPickOwnershipRepairs +
 * collectSeasonInventory), the same ones the Franchise Summary counter uses.
 */
import 'fake-indexeddb/auto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadWorkerModule, dispatchWorker } from '../../src/testSupport/dynastySoakRunner.js';
import { applyLeagueDelta } from '../../src/worker/serialization.js';
import { applyPickOwnershipRepairs, collectSeasonInventory } from '../../src/core/draft/draftPickInventory.js';
import { cache } from '../../src/db/cache.js';
import { DEFAULT_TEAMS } from '../../src/data/default-teams.js';
import { toWorker, toUI } from '../../src/worker/protocol.js';

const payloadOf = (msg) => (msg?.payload?._jsonPayload ? JSON.parse(msg.payload._jsonPayload) : msg?.payload);
const workerErrors = [];

// ── UI mirror: FULL_STATE replaces it, STATE_UPDATE deltas patch it ─────────
let ui = null;
function mirror(msg) {
  if (!msg) return;
  if (msg.type === toUI.ERROR) workerErrors.push(String(msg.payload?.message ?? ''));
  if (msg.type !== toUI.FULL_STATE && msg.type !== toUI.STATE_UPDATE) return;
  // postMessage structured-clones; do the same so the mirror shares nothing
  // with the worker's delta baseline.
  const payload = structuredClone(payloadOf(msg));
  ui = msg.type === toUI.FULL_STATE ? payload : applyLeagueDelta(ui, payload);
}
async function send(type, payload = {}, opts = {}) {
  const reply = await dispatchWorker(type, payload, { timeoutMs: 180000, ...opts });
  mirror(reply);
  return reply;
}
/** A STATE_UPDATE that changes nothing, as any later UI action would cause. */
const refreshView = () => send(toWorker.APPLY_COMMISSIONER_ACTIONS, { actions: [] });

beforeAll(async () => {
  await loadWorkerModule();
  globalThis.__dynastySoakBroadcast = mirror;
  await dispatchWorker(toWorker.INIT);
}, 240000);

afterAll(() => {
  delete globalThis.__dynastySoakBroadcast;
});

const BUF = 0;
const ARI = 28;
const key = (v) => String(Number(v));

/** Teams (by id) whose inventory holds pick `id`, with that record. */
function holdersIn(teams, id) {
  return teams.filter((t) => (t.picks ?? []).some((pk) => String(pk.id) === String(id)))
    .map((t) => ({ teamId: Number(t.id), record: t.picks.find((pk) => String(pk.id) === String(id)) }));
}

/** Picks `teamId` owns for `season` (rounds 1..7), by PR #1816's ownership rules. */
function ownedFor(teams, teamId, season) {
  const { teams: repaired } = applyPickOwnershipRepairs(teams);
  const ids = new Set();
  for (const row of collectSeasonInventory(repaired, season)) {
    const round = Number(row.pick?.round);
    if (round < 1 || round > 7) continue;
    if (key(row.pick?.currentOwner ?? row.holderTeamId) === key(teamId)) ids.add(row.pickId);
  }
  return ids;
}
const counts = (teams, season) => ({ buf: ownedFor(teams, BUF, season).size, ari: ownedFor(teams, ARI, season).size });

/** The pick is held by exactly one team, in the UI mirror AND the worker cache. */
function expectSingleOwner(id, teamId, originalOwner) {
  for (const [where, teams] of [['ui', ui.teams], ['cache', cache.getAllTeams()]]) {
    const held = holdersIn(teams, id);
    expect(held.map((h) => h.teamId), `${where}: holders of ${id}`).toEqual([teamId]);
    expect(held[0].record, `${where}: record ${id}`).toMatchObject({ currentOwner: teamId, originalOwner });
  }
}

function ownPick(teamId, season, round) {
  return (cache.getTeam(teamId).picks ?? []).find((pk) =>
    Number(pk.season) === season && Number(pk.round) === round && Number(pk.originalOwner) === teamId && !pk.isCompensatory);
}

async function tradePick(pickId, fromTeamId, toTeamId) {
  const reply = await send(toWorker.TRADE_OFFER, {
    fromTeamId, toTeamId, offering: { playerIds: [], pickIds: [pickId] }, receiving: { playerIds: [], pickIds: [] },
  });
  expect(payloadOf(reply).accepted, JSON.stringify(payloadOf(reply))).toBe(true);
}

describe.sequential('pick ownership changes reach the UI view without a reload', () => {
  let leagueId;
  let year;
  const traded = {};

  it('boots a 2025 league with BUF as the user team', async () => {
    workerErrors.length = 0;
    const boot = await send(toWorker.NEW_LEAGUE, {
      teams: DEFAULT_TEAMS, slotKey: 'save_slot_3', options: { year: 2025, rngSeed: 1817, userTeamId: BUF, salaryCap: 500 },
    });
    leagueId = payloadOf(boot).activeLeagueId;
    await send(toWorker.LOAD_SAVE, { leagueId });
    year = Number(ui.year);
    expect(year).toBe(2025);
    expect(ui.teams.find((t) => Number(t.id) === BUF).abbr).toBe('BUF');
    expect(ui.teams.find((t) => Number(t.id) === ARI).abbr).toBe('ARI');
    expect(counts(ui.teams, year)).toEqual({ buf: 7, ari: 7 });
    expect(counts(ui.teams, year + 1)).toEqual({ buf: 7, ari: 7 });
  }, 240000);

  it('a 2026 R7 trade moves the pick once, updates the 2026 counts and leaves the 2025 (upcoming) counts alone', async () => {
    const pk = ownPick(BUF, year + 1, 7);
    expect(pk).toBeTruthy();
    traded.nextYear = String(pk.id);
    await tradePick(pk.id, BUF, ARI);

    expectSingleOwner(traded.nextYear, ARI, BUF);
    expect(counts(ui.teams, year + 1)).toEqual({ buf: 6, ari: 8 });
    // The upcoming draft is the 2025 draft: a 2026 pick does not change it.
    expect(counts(ui.teams, year)).toEqual({ buf: 7, ari: 7 });
    expect(ui.year).toBe(2025);
  }, 240000);

  it('ownership survives SAVE_NOW → LOAD_SAVE', async () => {
    await send(toWorker.SAVE_NOW);
    await send(toWorker.LOAD_SAVE, { leagueId });
    expectSingleOwner(traded.nextYear, ARI, BUF);
    expect(counts(ui.teams, year + 1)).toEqual({ buf: 6, ari: 8 });
    expect(counts(ui.teams, year)).toEqual({ buf: 7, ari: 7 });
  }, 240000);

  it('a commissioner reassignment reaches the UI view', async () => {
    cache.setMeta({ commissionerMode: true });
    await refreshView();
    const pk = ownPick(5, year + 1, 3);
    traded.commissioner = String(pk.id);
    await send(toWorker.APPLY_COMMISSIONER_ACTIONS, { actions: [{ entityType: 'draftPick', entityId: pk.id, value: 6 }] });
    expectSingleOwner(traded.commissioner, 6, 5);
  }, 240000);

  it('an upcoming-draft (2025) R7 trade updates both upcoming counts without a reload', async () => {
    // Enter the draft phase with qualifying departures from team 3 so that
    // START_DRAFT awards compensatory picks (as in PR #1816 Scenario D).
    const movement = (playerId, aav, yrs, ovr) => ({
      id: `comp-move-${playerId}`, playerId, playerName: `Departed ${playerId}`, pos: 'WR',
      prevTeamId: 3, newTeamId: 8, aav, years: yrs, ovrAtDeparture: ovr,
      contract: { yearsTotal: yrs, years: yrs, baseAnnual: aav, signingBonus: 0 },
      qualifying: true, externalSigning: true, compSeason: year,
    });
    cache.setMeta({
      phase: 'draft', draftState: null,
      offseasonFaMovements: [movement('dep-a', 20, 4, 85), movement('dep-b', 3, 2, 70)],
      compPicksGeneratedForSeason: [], compPickAwardsHistory: [],
    });
    await refreshView(); // phase change → fresh baseline; the trade below is a delta
    expect(ui.phase).toBe('draft');

    const pk = ownPick(BUF, year, 7);
    traded.upcoming = String(pk.id);
    await tradePick(pk.id, BUF, ARI);
    expectSingleOwner(traded.upcoming, ARI, BUF);
    expect(counts(ui.teams, year)).toEqual({ buf: 6, ari: 8 });
    expect(counts(ui.teams, year + 1)).toEqual({ buf: 6, ari: 8 });
  }, 240000);

  it('compensatory awards reach the UI view; earlier traded picks keep their owners', async () => {
    const started = await send(toWorker.START_DRAFT);
    expect(started.type).toBe(toUI.DRAFT_STATE);
    const awards = cache.getMeta().compPickAwardsHistory[0].awards;
    expect(awards.map((a) => [a.teamId, a.round])).toEqual([[3, 5], [3, 7]]);

    await refreshView();
    const uiComps = ui.teams.find((t) => Number(t.id) === 3).picks.filter((pk) => pk.isCompensatory && Number(pk.season) === year);
    expect(uiComps.map((pk) => String(pk.id)).sort()).toEqual(awards.map((a) => String(a.pickId)).sort());
    for (const award of awards) expectSingleOwner(String(award.pickId), 3, 3);
    expectSingleOwner(traded.upcoming, ARI, BUF);
    expectSingleOwner(traded.nextYear, ARI, BUF);
    expectSingleOwner(traded.commissioner, 6, 5);
    expect(ownedFor(ui.teams, 3, year).size).toBe(9);
    expect(counts(ui.teams, year)).toEqual({ buf: 6, ari: 8 });
  }, 240000);

  it('the draft board and Draft History credit the traded pick to ARI, also after reload', async () => {
    const ds = cache.getMeta().draftState;
    expect(ds.picks.find((s) => String(s.inventoryPickId) === traded.upcoming))
      .toMatchObject({ teamId: ARI, originalTeamId: BUF, round: 7, isTraded: true });
    for (const award of cache.getMeta().compPickAwardsHistory[0].awards) {
      expect(ds.picks.find((s) => String(s.inventoryPickId) === String(award.pickId))).toMatchObject({ teamId: 3, isCompensatory: true });
    }

    // Run the draft; the user (BUF) takes the best prospect on each of its
    // turns. The last SIM_DRAFT_PICK finishes the draft and rolls the league
    // into the next season, which clears draftState.
    const seasonId = cache.getMeta().currentSeasonId;
    for (let guard = 0; guard < 400 && cache.getMeta().draftState; guard++) {
      const live = cache.getMeta().draftState;
      const slot = live.picks[live.currentPickIndex];
      if (!slot) break;
      if (Number(slot.teamId) !== BUF) {
        await send(toWorker.SIM_DRAFT_PICK);
        continue;
      }
      const prospect = cache.getAllPlayers().filter((p) => p.status === 'draft_eligible')
        .sort((a, b) => (b.ovr ?? 0) - (a.ovr ?? 0))[0];
      await send(toWorker.MAKE_DRAFT_PICK, { playerId: prospect.id });
    }

    // The player selected with the traded pick joined ARI.
    const drafted = () => cache.getAllPlayers().filter((p) => String(p.draftPickId) === traded.upcoming);
    expect(drafted()).toHaveLength(1);
    const [rookie] = drafted();
    expect(rookie).toMatchObject({ draftTeamId: ARI, draftOriginalTeamId: BUF, draftRound: 7, draftYear: year });
    expect(Number(rookie.teamId)).toBe(ARI);

    // Draft History (GET_DRAFT_CLASS) shows ARI, via BUF.
    const history = async () => {
      const model = payloadOf(await send(toWorker.GET_DRAFT_CLASS, { seasonId }))?.model;
      return (model?.picks ?? []).filter((row) => String(row.pickId) === traded.upcoming);
    };
    expect(await history()).toEqual([expect.objectContaining({ draftTeamId: ARI, viaTeamId: BUF, playerId: rookie.id })]);

    // The league is now in 2026: the 2026 draft is the upcoming one, and the
    // 2026 R7 BUF traded earlier now counts for ARI, not BUF.
    await refreshView();
    expect(Number(ui.year)).toBe(year + 1);
    expect(counts(ui.teams, Number(ui.year))).toEqual({ buf: 6, ari: 8 });
    expectSingleOwner(traded.nextYear, ARI, BUF);
    expectSingleOwner(traded.commissioner, 6, 5);

    await send(toWorker.SAVE_NOW);
    await send(toWorker.LOAD_SAVE, { leagueId });
    expect(await history()).toEqual([expect.objectContaining({ draftTeamId: ARI, viaTeamId: BUF, playerId: rookie.id })]);
    expect(Number(cache.getPlayer(rookie.id).teamId)).toBe(ARI);
    expect(counts(ui.teams, Number(ui.year))).toEqual({ buf: 6, ari: 8 });
    expectSingleOwner(traded.nextYear, ARI, BUF);
    expectSingleOwner(traded.commissioner, 6, 5);
    expect(workerErrors).toEqual([]);
  }, 900000);
});
