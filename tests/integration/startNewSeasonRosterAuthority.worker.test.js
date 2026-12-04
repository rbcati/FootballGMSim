import 'fake-indexeddb/auto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cache } from '../../src/db/cache.js';
import { DraftPicks, Meta, News, Players, Saves, Seasons, Teams, Transactions } from '../../src/db/index.js';
import { toUI, toWorker } from '../../src/worker/protocol.js';
import AiLogic from '../../src/core/ai-logic.js';

const USER_TEAM_ID = 0;
const SLOT_KEY = 'save_slot_1';
const TIMEOUT_MS = 180_000;

const waiters = new Map();
let messageSequence = 0;
let failNextPostType = null;

function installSelfBridge() {
  globalThis.self = {
    onmessage: null,
    postMessage(message) {
      if (message?.type === failNextPostType) {
        failNextPostType = null;
        throw new Error(`injected post-commit ${message.type} failure`);
      }
      if (message?.id == null || !waiters.has(message.id)) return;
      const resolve = waiters.get(message.id);
      waiters.delete(message.id);
      resolve(message);
    },
  };
}

function send(type, payload = {}) {
  const id = `start-season-roster-authority-${++messageSequence}`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      waiters.delete(id);
      reject(new Error(`Timeout waiting for ${type}`));
    }, TIMEOUT_MS);
    waiters.set(id, (message) => {
      clearTimeout(timer);
      resolve(message);
    });
    globalThis.self.onmessage({ data: { type, payload, id } });
  });
}

function payloadOf(message) {
  const payload = message?.payload;
  return payload && typeof payload._jsonPayload === 'string' ? JSON.parse(payload._jsonPayload) : payload;
}

function roster(teamId) {
  return cache.getPlayersByTeam(teamId).slice().sort((a, b) => String(a.id).localeCompare(String(b.id)));
}

function rosterIds(teamId) {
  return roster(teamId).map((player) => String(player.id));
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

async function authoritativeSnapshot() {
  return clone({
    meta: cache.getMeta(),
    teams: cache.getAllTeams().slice().sort((a, b) => Number(a.id) - Number(b.id)),
    players: cache.getAllPlayers().slice().sort((a, b) => String(a.id).localeCompare(String(b.id))),
    draftPicks: cache.getAllDraftPicks().slice().sort((a, b) => String(a.id).localeCompare(String(b.id))),
    seasonStats: cache.getAllSeasonStats().slice().sort((a, b) => String(a.playerId).localeCompare(String(b.playerId))),
    weekGames: cache.getWeekGames(),
    transactions: await Transactions.loadRecent(4000),
    seasons: await Seasons.loadAll(),
  });
}

async function persistedSnapshot() {
  return clone({
    meta: await Meta.load(),
    teams: (await Teams.loadAll()).sort((a, b) => Number(a.id) - Number(b.id)),
    players: (await Players.loadAll()).sort((a, b) => String(a.id).localeCompare(String(b.id))),
    draftPicks: (await DraftPicks.loadAll()).sort((a, b) => String(a.id).localeCompare(String(b.id))),
    transactions: await Transactions.loadRecent(4000),
    seasons: await Seasons.loadAll(),
  });
}

function trimRoster(teamId, count) {
  for (const player of roster(teamId).slice(count)) {
    cache.updatePlayer(player.id, { teamId: null, status: 'free_agent', ovr: 59, potential: 59, age: 27 });
  }
  expect(roster(teamId)).toHaveLength(count);
}

async function bootDraftLeague() {
  const boot = await send(toWorker.USE_SAFE_STARTER_LEAGUE, {
    slotKey: SLOT_KEY,
    options: { rngSeed: 1684, userTeamId: USER_TEAM_ID, name: `Start Season Authority ${Date.now()}` },
  });
  expect(boot.type, JSON.stringify(payloadOf(boot))).toBe(toUI.FULL_STATE);
  // The legacy 'offseason' entry: these cases exercise roster/cap authority,
  // not the draft. START_NEW_SEASON from 'draft' now requires a completed
  // draft (covered in draftRolloverGate.worker.test.js).
  cache.setMeta({ phase: 'offseason', currentWeek: 1 });
  delete globalThis.__FOOTBALL_GM_LITE_BATCH_SIM__;
}

beforeAll(async () => {
  installSelfBridge();
  await import('../../src/worker/worker.js');
  const ready = await send(toWorker.INIT);
  expect(ready.type).toBe(toUI.READY);
}, TIMEOUT_MS);

beforeEach(async () => {
  failNextPostType = null;
  await bootDraftLeague();
}, TIMEOUT_MS);

afterAll(() => {
  delete globalThis.__FOOTBALL_GM_LITE_BATCH_SIM__;
  delete globalThis.self;
});

describe('START_NEW_SEASON roster-management authority', () => {
  it('allows an underfilled interactive user into preseason without auto-managing that roster', async () => {
    trimRoster(USER_TEAM_ID, 52);
    const idsBefore = rosterIds(USER_TEAM_ID);
    const contractsBefore = roster(USER_TEAM_ID).map((player) => [String(player.id), clone(player.contract)]);
    const userMoneyBefore = clone({ deadCap: cache.getTeam(USER_TEAM_ID)?.deadCap, deadMoneyNextYear: cache.getTeam(USER_TEAM_ID)?.deadMoneyNextYear });

    const reply = await send(toWorker.START_NEW_SEASON);

    expect(reply.type, JSON.stringify(payloadOf(reply))).toBe(toUI.FULL_STATE);
    expect(cache.getMeta()?.phase).toBe('preseason');
    expect(rosterIds(USER_TEAM_ID)).toEqual(idsBefore);
    expect(roster(USER_TEAM_ID).map((player) => [String(player.id), clone(player.contract)])).toEqual(contractsBefore);
    expect({ deadCap: cache.getTeam(USER_TEAM_ID)?.deadCap, deadMoneyNextYear: cache.getTeam(USER_TEAM_ID)?.deadMoneyNextYear }).toEqual(userMoneyBefore);
  }, TIMEOUT_MS);

  it('includes an underfilled user in explicit headless reconciliation', async () => {
    trimRoster(USER_TEAM_ID, 52);
    globalThis.__FOOTBALL_GM_LITE_BATCH_SIM__ = true;

    const reply = await send(toWorker.START_NEW_SEASON);

    expect(reply.type, JSON.stringify(payloadOf(reply))).toBe(toUI.FULL_STATE);
    expect(cache.getMeta()?.phase).toBe('preseason');
    expect(roster(USER_TEAM_ID).length).toBeGreaterThanOrEqual(53);
  }, TIMEOUT_MS);

  it('still reconciles an underfilled AI team during interactive rollover', async () => {
    const aiTeamId = Number(cache.getAllTeams().find((team) => Number(team.id) !== USER_TEAM_ID).id);
    trimRoster(aiTeamId, 52);

    const reply = await send(toWorker.START_NEW_SEASON);

    expect(reply.type, JSON.stringify(payloadOf(reply))).toBe(toUI.FULL_STATE);
    expect(cache.getMeta()?.phase).toBe('preseason');
    expect(roster(aiTeamId).length).toBeGreaterThanOrEqual(53);
  }, TIMEOUT_MS);

  it('passes reconciliation actual completion cost into the targeted rollover cap retry', async () => {
    const aiTeamId = Number(cache.getAllTeams().find((team) => Number(team.id) !== USER_TEAM_ID).id);
    const completionCost = 1.2;
    const ensureSpy = vi.spyOn(AiLogic, 'ensureMinimumRosters')
      .mockResolvedValueOnce({
        failures: [{
          teamId: aiTeamId,
          rosterCount: 52,
          remainingSlots: 1,
          cheapestActualCompletionCost: completionCost,
          reason: 'no_feasible_completion',
        }],
        signedByTeam: [],
      })
      .mockResolvedValueOnce({ failures: [], signedByTeam: [{ teamId: aiTeamId, signed: 1, rosterCount: 53 }] });
    const capSpy = vi.spyOn(AiLogic, 'executeAICapManagement').mockResolvedValue({ failures: [], teamsManaged: 1 });

    const reply = await send(toWorker.START_NEW_SEASON);

    expect(reply.type, JSON.stringify(payloadOf(reply))).toBe(toUI.FULL_STATE);
    expect(capSpy).toHaveBeenCalledTimes(1);
    const options = capSpy.mock.calls[0][0];
    expect(options.teamIds).toEqual([aiTeamId]);
    expect(options.rosterCompletionReserveByTeam).toBeInstanceOf(Map);
    expect(options.rosterCompletionReserveByTeam.get(aiTeamId)).toBe(completionCost);
    ensureSpy.mockRestore();
    capSpy.mockRestore();
  }, TIMEOUT_MS);

  it('reports a genuine AI failure without stranding START_NEW_SEASON in preseason', async () => {
    const aiTeamId = Number(cache.getAllTeams().find((team) => Number(team.id) !== USER_TEAM_ID).id);
    trimRoster(aiTeamId, 52);
    for (const player of cache.getAllPlayers()) {
      if (player.teamId == null) cache.updatePlayer(player.id, { status: 'retired', retired: true });
    }
    const before = clone({
      phase: cache.getMeta()?.phase,
      year: cache.getMeta()?.year,
      season: cache.getMeta()?.season,
      currentSeasonId: cache.getMeta()?.currentSeasonId,
    });

    const reply = await send(toWorker.START_NEW_SEASON);
    const failure = payloadOf(reply)?.rosterLegalityFailure;

    expect(reply.type).toBe(toUI.ERROR);
    expect(failure?.teamId).toBe(aiTeamId);
    expect(Number(failure?.teamId)).not.toBe(USER_TEAM_ID);
    expect({
      phase: cache.getMeta()?.phase,
      year: cache.getMeta()?.year,
      season: cache.getMeta()?.season,
      currentSeasonId: cache.getMeta()?.currentSeasonId,
    }).toEqual(before);
  }, TIMEOUT_MS);

  it('makes a failed multi-team rollover fully atomic and allows one clean retry', async () => {
    const aiTeamIds = cache.getAllTeams()
      .map((team) => Number(team.id))
      .filter((teamId) => teamId !== USER_TEAM_ID)
      .sort((a, b) => a - b);
    const repairableTeamId = aiTeamIds[0];
    const legalTeamId = aiTeamIds[1];
    const impossibleTeamId = aiTeamIds[2];
    trimRoster(repairableTeamId, 52);
    trimRoster(impossibleTeamId, 52);
    const released = cache.getAllPlayers()
      .filter((player) => player.teamId == null && player.status === 'free_agent')
      .sort((a, b) => String(a.id).localeCompare(String(b.id)));
    const firstCandidate = released[0];
    cache.updatePlayer(firstCandidate.id, { status: 'free_agent', retired: false, ovr: 59, potential: 59, age: 27 });
    for (const player of released.slice(1)) cache.updatePlayer(player.id, { status: 'retired', retired: true });
    const initialSave = await send(toWorker.SAVE_NOW);
    expect(initialSave.type).not.toBe(toUI.ERROR);
    const before = await authoritativeSnapshot();
    const persistedBefore = await persistedSnapshot();
    const beforeYear = Number(before.meta.year);
    const legalRosterBefore = rosterIds(legalTeamId);

    const failed = await send(toWorker.START_NEW_SEASON);

    expect(failed.type).toBe(toUI.ERROR);
    expect(payloadOf(failed)?.rosterLegalityFailure?.teamId).toBe(impossibleTeamId);
    expect(await authoritativeSnapshot()).toEqual(before);
    expect(rosterIds(repairableTeamId)).toHaveLength(52);
    expect(rosterIds(legalTeamId)).toEqual(legalRosterBefore);
    expect(rosterIds(impossibleTeamId)).toHaveLength(52);

    const saved = await send(toWorker.SAVE_NOW);
    expect(saved.type).not.toBe(toUI.ERROR);
    expect(await authoritativeSnapshot()).toEqual(before);
    expect(await persistedSnapshot()).toEqual(persistedBefore);

    const secondCandidate = cache.getAllPlayers()
      .filter((player) => player.teamId == null && player.status === 'retired' && player.id !== firstCandidate.id)
      .sort((a, b) => String(a.id).localeCompare(String(b.id)))[0];
    cache.updatePlayer(secondCandidate.id, { status: 'free_agent', retired: false, ovr: 59, potential: 59, age: 27 });
    const transactionsBeforeRetry = await Transactions.loadRecent(4000);

    const retried = await send(toWorker.START_NEW_SEASON);

    expect(retried.type, JSON.stringify(payloadOf(retried))).toBe(toUI.FULL_STATE);
    expect(cache.getMeta()?.phase).toBe('preseason');
    expect(Number(cache.getMeta()?.year)).toBe(beforeYear + 1);
    expect(roster(repairableTeamId).length).toBeGreaterThanOrEqual(53);
    expect(roster(impossibleTeamId).length).toBeGreaterThanOrEqual(53);
    const transactionsAfterRetry = await Transactions.loadRecent(4000);
    const newTransactions = transactionsAfterRetry.filter((tx) =>
      !transactionsBeforeRetry.some((beforeTx) => String(beforeTx.id) === String(tx.id)),
    );
    const rolloverSigns = newTransactions.filter((tx) => tx.type === 'SIGN'
      && [repairableTeamId, impossibleTeamId].includes(Number(tx.teamId)));
    expect(rolloverSigns).toHaveLength(2);
    expect(new Set(rolloverSigns.map((tx) => String(tx.playerId ?? tx.details?.playerId))).size).toBe(2);
  }, TIMEOUT_MS);

  it('rolls back a real rollover signing when START_NEW_SEASON reconciliation throws', async () => {
    const aiTeamId = Number(cache.getAllTeams().find((team) => Number(team.id) !== USER_TEAM_ID).id);
    trimRoster(aiTeamId, 52);
    const freeAgent = cache.getAllPlayers().find((player) => player.teamId == null && player.status === 'free_agent');
    const originalPlayerReference = cache.getPlayer(freeAgent.id);
    const savedBaseline = await send(toWorker.SAVE_NOW);
    expect(savedBaseline.type).toBe(toUI.SAVED);
    const before = await authoritativeSnapshot();
    const cacheBefore = clone(cache.snapshotStartNewSeasonState());
    const playerBefore = clone(originalPlayerReference);
    const transactionsBefore = await Transactions.loadRecent(4000);
    const realEnsureMinimumRosters = AiLogic.ensureMinimumRosters;
    const reconciliationFault = vi.spyOn(AiLogic, 'ensureMinimumRosters')
      .mockImplementationOnce((options) => realEnsureMinimumRosters.call(AiLogic, options))
      .mockImplementationOnce(async (options) => {
        await realEnsureMinimumRosters.call(AiLogic, options);
        throw new Error('injected reconciliation failure after real signing');
      });

    const failed = await send(toWorker.START_NEW_SEASON);
    reconciliationFault.mockRestore();

    expect(failed.type).toBe(toUI.ERROR);
    expect(payloadOf(failed)?.message).toContain('injected reconciliation failure');
    expect(await authoritativeSnapshot()).toEqual(before);
    expect(clone(cache.snapshotStartNewSeasonState())).toEqual(cacheBefore);
    expect(cache.getPlayersByTeam(aiTeamId)).toHaveLength(52);
    expect(cache.getPlayer(freeAgent.id)).toEqual(playerBefore);
    expect(originalPlayerReference).toEqual(playerBefore);
    expect(await Transactions.loadRecent(4000)).toEqual(transactionsBefore);

    const savedAfterFailure = await send(toWorker.SAVE_NOW);
    expect(savedAfterFailure.type).toBe(toUI.SAVED);
    expect(await Transactions.loadRecent(4000)).toEqual(transactionsBefore);
  }, TIMEOUT_MS);

  it('keeps the committed new season authoritative when success delivery throws', async () => {
    const aiTeamId = Number(cache.getAllTeams().find((team) => Number(team.id) !== USER_TEAM_ID).id);
    trimRoster(aiTeamId, 52);
    const signedPlayerId = cache.getAllPlayers().find((player) => player.teamId == null && player.status === 'free_agent').id;
    cache.setMeta({ championTeamId: 1, runnerUpTeamId: 2 });
    const savedBaseline = await send(toWorker.SAVE_NOW);
    expect(savedBaseline.type).toBe(toUI.SAVED);
    const oldMeta = clone(cache.getMeta());
    const transactionsBefore = await Transactions.loadRecent(4000);
    const seasonsBefore = await Seasons.loadAll();
    failNextPostType = toUI.SEASON_START;

    const failedDelivery = await send(toWorker.START_NEW_SEASON);

    expect(failedDelivery.type).toBe(toUI.ERROR);
    expect(payloadOf(failedDelivery)?.message).toContain('injected post-commit SEASON_START failure');
    expect(cache.getMeta()).toMatchObject({
      year: Number(oldMeta.year) + 1,
      season: Number(oldMeta.season) + 1,
      currentSeasonId: `s${Number(oldMeta.season) + 1}`,
      phase: 'preseason',
    });
    expect((await Meta.load()).currentSeasonId).toBe(`s${Number(oldMeta.season) + 1}`);
    expect(cache.getPlayersByTeam(aiTeamId)).toHaveLength(53);
    expect((await Players.load(signedPlayerId)).teamId).toBe(aiTeamId);
    const matchingSigns = (await Transactions.loadRecent(4000)).filter((tx) => tx.type === 'SIGN'
      && Number(tx.teamId) === aiTeamId
      && String(tx.playerId ?? tx.details?.playerId) === String(signedPlayerId));
    expect(matchingSigns).toHaveLength(1);
    expect(await Seasons.loadAll()).toHaveLength(seasonsBefore.length + 1);

    const duplicateAttempt = await send(toWorker.START_NEW_SEASON);
    expect(duplicateAttempt.type).toBe(toUI.ERROR);
    expect(payloadOf(duplicateAttempt)?.message).toContain('Cannot start new season from phase "preseason"');
    expect((await Transactions.loadRecent(4000)).filter((tx) => tx.type === 'SIGN'
      && String(tx.playerId ?? tx.details?.playerId) === String(signedPlayerId))).toHaveLength(1);

    cache.reset();
    const reloaded = await send(toWorker.LOAD_SAVE, { leagueId: SLOT_KEY });
    expect(reloaded.type).toBe(toUI.FULL_STATE);
    expect(cache.getMeta()).toMatchObject({
      year: Number(oldMeta.year) + 1,
      currentSeasonId: `s${Number(oldMeta.season) + 1}`,
      phase: 'preseason',
    });
    expect(cache.getPlayersByTeam(aiTeamId)).toHaveLength(53);
    expect(await Seasons.loadAll()).toHaveLength(seasonsBefore.length + 1);
    expect((await Transactions.loadRecent(4000)).filter((tx) => tx.type === 'SIGN'
      && String(tx.playerId ?? tx.details?.playerId) === String(signedPlayerId))).toHaveLength(1);
    expect((await Transactions.loadRecent(4000)).length).toBe(transactionsBefore.length + 1);
  }, TIMEOUT_MS);

  it('rolls back when the final authoritative rollover transaction aborts', async () => {
    const aiTeamId = Number(cache.getAllTeams().find((team) => Number(team.id) !== USER_TEAM_ID).id);
    trimRoster(aiTeamId, 52);
    cache.setMeta({ championTeamId: 1, runnerUpTeamId: 2 });
    const savedBaseline = await send(toWorker.SAVE_NOW);
    expect(savedBaseline.type).toBe(toUI.SAVED);
    const before = await authoritativeSnapshot();
    const persistedBefore = await persistedSnapshot();
    const originalTeamReference = cache.getTeam(aiTeamId);
    const teamBefore = clone(originalTeamReference);
    const realEnsureMinimumRosters = AiLogic.ensureMinimumRosters;
    const abortingTransaction = vi.spyOn(AiLogic, 'ensureMinimumRosters')
      .mockImplementationOnce((options) => realEnsureMinimumRosters.call(AiLogic, options))
      .mockImplementationOnce(async (options) => {
        const result = await realEnsureMinimumRosters.call(AiLogic, options);
        options.transactionSink.push({ type: 'SIGN', uncloneable: () => true });
        return result;
      });

    const aborted = await send(toWorker.START_NEW_SEASON);
    abortingTransaction.mockRestore();

    expect(aborted.type).toBe(toUI.ERROR);
    expect(await authoritativeSnapshot()).toEqual(before);
    expect(await persistedSnapshot()).toEqual(persistedBefore);
    expect(cache.getTeam(aiTeamId)).toBe(originalTeamReference);
    expect(originalTeamReference).toEqual(teamBefore);

    const retried = await send(toWorker.START_NEW_SEASON);
    expect(retried.type, JSON.stringify(payloadOf(retried))).toBe(toUI.FULL_STATE);
    expect(cache.getMeta()?.phase).toBe('preseason');
    expect(cache.getPlayersByTeam(aiTeamId)).toHaveLength(53);
  }, TIMEOUT_MS);

  it('treats a deferred save-manifest failure as post-commit best effort', async () => {
    const oldSeason = Number(cache.getMeta()?.season);
    const manifestFailure = vi.spyOn(Saves, 'save').mockRejectedValueOnce(new Error('injected manifest failure'));

    const reply = await send(toWorker.START_NEW_SEASON);
    manifestFailure.mockRestore();

    expect(reply.type, JSON.stringify(payloadOf(reply))).toBe(toUI.FULL_STATE);
    expect(cache.getMeta()).toMatchObject({ season: oldSeason + 1, phase: 'preseason' });
    expect((await Meta.load()).season).toBe(oldSeason + 1);
  }, TIMEOUT_MS);

  it('retains the interactive 53-player gate before regular-season entry', async () => {
    trimRoster(USER_TEAM_ID, 52);
    cache.setMeta({ phase: 'preseason', currentWeek: 1 });

    const reply = await send(toWorker.ADVANCE_WEEK, { skipUserGame: true });

    expect(reply.type).toBe(toUI.ERROR);
    expect(payloadOf(reply)?.message).toContain('Roster minimum not met');
    expect(cache.getMeta()?.phase).toBe('preseason');
    expect(roster(USER_TEAM_ID)).toHaveLength(52);
  }, TIMEOUT_MS);

  it('rolls back a real AI cutdown when later preseason reconciliation throws', async () => {
    const aiTeamId = Number(cache.getAllTeams().find((team) => Number(team.id) !== USER_TEAM_ID).id);
    const rosterTemplate = roster(aiTeamId)[0];
    const contract = clone(rosterTemplate.contract);
    delete contract.amount;
    delete contract.salary;
    const candidate = {
      ...clone(rosterTemplate),
      id: 'atomic-cutdown-54',
      teamId: aiTeamId,
      status: 'active',
      pos: 'WR',
      ovr: 1,
      potential: 1,
      age: 30,
      contract,
      depthOrder: 54,
      depthChart: 'reserve',
    };
    cache.setPlayer(candidate);
    cache.setMeta({ phase: 'preseason', currentWeek: 1 });
    expect(roster(aiTeamId)).toHaveLength(54);
    const savedBaseline = await send(toWorker.SAVE_NOW);
    expect(savedBaseline.type).toBe(toUI.SAVED);

    const originalPlayerReference = cache.getPlayer(candidate.id);
    const originalTeamReference = cache.getTeam(aiTeamId);
    const before = await authoritativeSnapshot();
    const cacheBefore = clone(cache.snapshotStartNewSeasonState());
    const pendingBefore = clone(globalThis.__DYNASTY_SOAK_PENDING_DIRTY__ ?? {
      meta: false, teams: [], players: [], games: [], seasonStats: [], draftPicks: [],
    });
    const playerBefore = clone(originalPlayerReference);
    const teamBefore = clone(originalTeamReference);
    const transactionsBefore = await Transactions.loadRecent(4000);

    const reconciliationFault = vi.spyOn(AiLogic, 'ensureMinimumRosters')
      .mockRejectedValueOnce(new Error('injected reconciliation failure after real cutdown'));
    const failed = await send(toWorker.ADVANCE_WEEK, { skipUserGame: true });
    reconciliationFault.mockRestore();

    expect(failed.type).toBe(toUI.ERROR);
    expect(payloadOf(failed)?.message).toContain('injected reconciliation failure');
    expect(await authoritativeSnapshot()).toEqual(before);
    expect(clone(cache.snapshotStartNewSeasonState())).toEqual(cacheBefore);
    expect(clone(globalThis.__DYNASTY_SOAK_PENDING_DIRTY__ ?? null)).toEqual(pendingBefore);
    expect(cache.getPlayersByTeam(aiTeamId)).toHaveLength(54);
    expect(cache.getPlayer(candidate.id)).toEqual(playerBefore);
    expect(cache.getTeam(aiTeamId)).toEqual(teamBefore);
    expect(originalPlayerReference).toEqual(playerBefore);
    expect(originalTeamReference).toEqual(teamBefore);
    expect(await Transactions.loadRecent(4000)).toEqual(transactionsBefore);

    const savedAfterFailure = await send(toWorker.SAVE_NOW);
    expect(savedAfterFailure.type).toBe(toUI.SAVED);
    cache.reset();
    const reloadedAfterFailure = await send(toWorker.LOAD_SAVE, { leagueId: SLOT_KEY });
    expect(reloadedAfterFailure.type).toBe(toUI.FULL_STATE);
    expect(cache.getPlayersByTeam(aiTeamId)).toHaveLength(54);
    expect(cache.getPlayer(candidate.id)).toMatchObject(playerBefore);
    expect(await Transactions.loadRecent(4000)).toEqual(transactionsBefore);
    expect(cache.getMeta()).toMatchObject({
      season: before.meta.season,
      currentSeasonId: before.meta.currentSeasonId,
      currentWeek: before.meta.currentWeek,
      phase: before.meta.phase,
      schedule: before.meta.schedule,
    });

    const succeeded = await send(toWorker.ADVANCE_WEEK, { skipUserGame: true });
    expect(succeeded.type, JSON.stringify(payloadOf(succeeded))).toBe(toUI.WEEK_COMPLETE);
    expect(cache.getPlayersByTeam(aiTeamId)).toHaveLength(53);
    expect(cache.getPlayer(candidate.id)).toMatchObject({ teamId: null, status: 'free_agent', contract });
    const transactionsAfterSuccess = await Transactions.loadRecent(4000);
    const matchingReleases = transactionsAfterSuccess.filter((tx) => tx.type === 'RELEASE'
      && Number(tx.teamId) === aiTeamId
      && String(tx.playerId ?? tx.details?.playerId) === String(candidate.id));
    expect(matchingReleases).toHaveLength(1);

    const savedAfterSuccess = await send(toWorker.SAVE_NOW);
    expect(savedAfterSuccess.type).toBe(toUI.SAVED);
    cache.reset();
    const reloadedAfterSuccess = await send(toWorker.LOAD_SAVE, { leagueId: SLOT_KEY });
    expect(reloadedAfterSuccess.type).toBe(toUI.FULL_STATE);
    const releasesAfterReload = (await Transactions.loadRecent(4000)).filter((tx) => tx.type === 'RELEASE'
      && Number(tx.teamId) === aiTeamId
      && String(tx.playerId ?? tx.details?.playerId) === String(candidate.id));
    expect(releasesAfterReload).toHaveLength(1);
  }, TIMEOUT_MS);
});

describe('START_NEW_SEASON cap authority (staff payroll, dead money, atomic refusal)', () => {
  // The real cap charges the worker enforces: active player cap hits + staff
  // payroll + dead money (recalculateTeamCap → team.capRoom).
  function realCapRoom(teamId) {
    const team = cache.getTeam(teamId);
    return Number(team?.capRoom ?? 0);
  }

  async function newsSnapshot() {
    return clone((await News.getRecent(4000)).slice().sort((a, b) => String(a.id).localeCompare(String(b.id))));
  }

  it('repairs an AI team the staff payroll puts over the cap instead of committing it over the cap', async () => {
    const aiTeamId = Number(cache.getAllTeams().find((team) => Number(team.id) !== USER_TEAM_ID).id);
    // Push this team's player payroll so that players + dead money fit the
    // cap with room to spare but players + staff do not, even next season.
    const team = cache.getTeam(aiTeamId);
    const staff = Number(team.staffPayroll ?? 0);
    expect(staff).toBeGreaterThan(5);
    const cap = Number(team.capTotal);
    const players = roster(aiTeamId);
    const others = players.slice(1).reduce((sum, p) => sum + Number(p.contract?.baseAnnual ?? 0), 0);
    const star = players[0];
    const target = cap + 30 - staff - others; // 30M over next year's projected growth
    cache.updatePlayer(star.id, { contract: { ...star.contract, baseAnnual: target, signingBonus: 0, years: 1, yearsRemaining: 1, yearsTotal: 1 } });
    const other = players[1];
    cache.updatePlayer(other.id, { contract: { ...other.contract, baseAnnual: 25, signingBonus: 0, years: 3, yearsRemaining: 3, yearsTotal: 3 } });
    // A few minimum-salary street free agents, the cheapest eligible fill.
    for (let i = 0; i < 6; i += 1) {
      const template = players[2 + i];
      cache.setPlayer({
        ...clone(template),
        id: `cap-authority-fa-${i}`,
        teamId: null,
        status: 'free_agent',
        ovr: 55,
        potential: 55,
        age: 26,
        contract: { baseAnnual: 0.8, signingBonus: 0, years: 1, yearsRemaining: 1, yearsTotal: 1 },
      });
    }

    const reply = await send(toWorker.START_NEW_SEASON);

    expect(reply.type, JSON.stringify(payloadOf(reply))).toBe(toUI.FULL_STATE);
    expect(cache.getMeta()?.phase).toBe('preseason');
    for (const t of cache.getAllTeams()) {
      if (Number(t.id) === USER_TEAM_ID) continue;
      expect({ team: t.abbr, overCap: realCapRoom(t.id) < -0.01, roster: roster(t.id).length >= 53 })
        .toEqual({ team: t.abbr, overCap: false, roster: true });
    }
  }, TIMEOUT_MS);

  it('refills holes left by cap releases with the greedy fill even when the completion search finds nothing', async () => {
    const aiTeamId = Number(cache.getAllTeams().find((team) => Number(team.id) !== USER_TEAM_ID).id);
    const team = cache.getTeam(aiTeamId);
    const players = roster(aiTeamId);
    const others = players.slice(1).reduce((sum, p) => sum + Number(p.contract?.baseAnnual ?? 0), 0);
    const star = players[0];
    cache.updatePlayer(star.id, { contract: { ...star.contract, baseAnnual: Number(team.capTotal) + 30 - Number(team.staffPayroll ?? 0) - others, signingBonus: 0, years: 1, yearsRemaining: 1, yearsTotal: 1 } });
    for (let i = 0; i < 6; i += 1) {
      cache.setPlayer({ ...clone(players[2 + i]), id: `greedy-retry-fa-${i}`, teamId: null, status: 'free_agent', ovr: 55, potential: 55, age: 26, contract: { baseAnnual: 0.8, signingBonus: 0, years: 1, yearsRemaining: 1, yearsTotal: 1 } });
    }
    // An exhausted completion search: signs nobody, reports the real shortfall.
    const exhausted = vi.spyOn(AiLogic, 'ensureMinimumRosters').mockImplementation(async () => ({
      failures: cache.getAllTeams()
        .filter((t) => Number(t.id) !== USER_TEAM_ID && roster(t.id).length < 53)
        .map((t) => ({ teamId: Number(t.id), rosterCount: roster(t.id).length, reason: 'recovery_search_exhausted' })),
    }));
    try {
      const reply = await send(toWorker.START_NEW_SEASON);
      expect(reply.type, JSON.stringify(payloadOf(reply))).toBe(toUI.FULL_STATE);
    } finally {
      exhausted.mockRestore();
    }
    expect(roster(aiTeamId).length).toBeGreaterThanOrEqual(53);
    expect(realCapRoom(aiTeamId)).toBeGreaterThanOrEqual(-0.01);
  }, TIMEOUT_MS);

  it('refuses a rollover it cannot bring under the cap and leaves the saved franchise unchanged', async () => {
    const aiTeamId = Number(cache.getAllTeams().find((team) => Number(team.id) !== USER_TEAM_ID).id);
    // Dead money that alone exceeds next season's cap: no release can fix it.
    cache.updateTeam(aiTeamId, { deadMoneyNextYear: 1000 });
    const initialSave = await send(toWorker.SAVE_NOW);
    expect(initialSave.type).not.toBe(toUI.ERROR);
    const before = await authoritativeSnapshot();
    const persistedBefore = await persistedSnapshot();
    const newsBefore = await newsSnapshot();

    const reply = await send(toWorker.START_NEW_SEASON);

    expect(reply.type).toBe(toUI.ERROR);
    expect(payloadOf(reply)?.message).toMatch(/cannot enter preseason over the salary cap/);
    expect(Number(payloadOf(reply)?.rosterCapFailure?.teamId)).toBe(aiTeamId);
    // Phase, week, rosters, contracts, cap commitments, draft picks,
    // transactions and news: identical in memory and on disk.
    expect(await authoritativeSnapshot()).toEqual(before);
    expect(await newsSnapshot()).toEqual(newsBefore);
    const saved = await send(toWorker.SAVE_NOW);
    expect(saved.type).not.toBe(toUI.ERROR);
    expect(await persistedSnapshot()).toEqual(persistedBefore);
    expect(await newsSnapshot()).toEqual(newsBefore);
    expect(cache.getMeta()).toMatchObject({ phase: 'offseason', currentWeek: 1 });
  }, TIMEOUT_MS);
});
