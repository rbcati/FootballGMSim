/**
 * Contract length persistence (PR #1809 stage 2).
 *
 * Reproduced: durability:5 failed continuity.contract-years-do-not-increase-
 * without-contract-write at season 2 (players 1, 2, 3, ... went 1 -> 2 years).
 * The contract-expiry decrement wrote contract.years = 1 but left the legacy
 * mirror player.years = 2; on the next LOAD_SAVE, repairLegacyPlayerContract
 * preferred the stale mirror and restored 2 years. Free-agent signings had the
 * same split: the offer contract carries no yearsRemaining and the player kept
 * his previous contract's mirrors, so a 4-year deal could read as 1 year.
 *
 * The contract is the authority at every write: years, yearsRemaining,
 * yearsTotal and the legacy mirrors all hold the agreed length, through a
 * reload and through the next offseason's expiry step.
 */
import 'fake-indexeddb/auto';
import { beforeAll, describe, expect, it } from 'vitest';
import { loadWorkerModule, dispatchWorker } from '../../src/testSupport/dynastySoakRunner.js';
import { cache } from '../../src/db/cache.js';
import { Players } from '../../src/db/index.js';
import { DEFAULT_TEAMS } from '../../src/data/default-teams.js';
import { toWorker, toUI } from '../../src/worker/protocol.js';

const USER = 0; // Buffalo
const payloadOf = (msg) => (msg?.payload?._jsonPayload ? JSON.parse(msg.payload._jsonPayload) : msg?.payload);

function lengths(id) {
  const p = cache.getPlayer(id);
  return {
    years: p?.contract?.years,
    yearsRemaining: p?.contract?.yearsRemaining,
    yearsTotal: p?.contract?.yearsTotal,
    legacyYears: p?.years,
    legacyYearsTotal: p?.yearsTotal,
    contractYearsLeft: p?.contractYearsLeft,
  };
}

const expected = (remaining, total) => ({
  years: remaining,
  yearsRemaining: remaining,
  yearsTotal: total,
  legacyYears: remaining,
  legacyYearsTotal: total,
  contractYearsLeft: remaining,
});

/** A street free agent still carrying the mirrors of an expired 1-year deal. */
function staleFreeAgent(id, template) {
  return {
    ...JSON.parse(JSON.stringify(template)),
    id,
    name: `Stale Mirror ${id}`,
    teamId: null,
    status: 'free_agent',
    ovr: 60,
    potential: 60,
    age: 26,
    offers: [],
    extensionDecision: null,
    years: 1,
    yearsTotal: 1,
    contractYearsLeft: 1,
    contract: { baseAnnual: 0.9, signingBonus: 0, years: 1, yearsTotal: 1 },
  };
}

let leagueId;

beforeAll(async () => {
  await loadWorkerModule();
  await dispatchWorker(toWorker.INIT);
  const boot = await dispatchWorker(toWorker.NEW_LEAGUE, { teams: DEFAULT_TEAMS, slotKey: 'save_slot_6', options: { year: 2026, rngSeed: 5150, userTeamId: USER, salaryCap: 500 } }, { timeoutMs: 180000 });
  leagueId = payloadOf(boot).activeLeagueId;
  await dispatchWorker(toWorker.LOAD_SAVE, { leagueId });
}, 240000);

describe.sequential('contract length is one value in every copy', () => {
  it('2- and 4-year signings persist their agreed length through save/reload and the next offseason', async () => {
    const template = cache.getPlayersByTeam(USER)[0];
    cache.setMeta({ phase: 'free_agency' });
    // Written straight to the cache's map as an old save would hold them.
    for (const id of ['len-2', 'len-4']) {
      const row = staleFreeAgent(id, template);
      cache.setPlayer(row);
      Object.assign(cache.getPlayer(id), { years: 1, yearsTotal: 1, contractYearsLeft: 1 });
    }

    // Offer-shaped contracts: no yearsRemaining, as AI and user offers are built.
    for (const [id, years] of [['len-2', 2], ['len-4', 4]]) {
      const signed = await dispatchWorker(toWorker.SIGN_PLAYER, { playerId: id, teamId: USER, contract: { baseAnnual: 1.1, signingBonus: 0, yearsTotal: years, years } });
      expect(signed.type, JSON.stringify(payloadOf(signed))).not.toBe(toUI.ERROR);
    }
    expect(lengths('len-2')).toEqual(expected(2, 2));
    expect(lengths('len-4')).toEqual(expected(4, 4));

    await dispatchWorker(toWorker.SAVE_NOW);
    await dispatchWorker(toWorker.LOAD_SAVE, { leagueId });
    expect(lengths('len-2')).toEqual(expected(2, 2));
    expect(lengths('len-4')).toEqual(expected(4, 4));

    // The next re-signing window closes: every contract ticks down one season.
    cache.setMeta({ phase: 'offseason_resign' });
    const advanced = await dispatchWorker(toWorker.ADVANCE_OFFSEASON, {}, { timeoutMs: 180000 });
    expect(advanced.type, JSON.stringify(payloadOf(advanced))).not.toBe(toUI.ERROR);
    expect(cache.getMeta().phase).toBe('free_agency');
    expect(lengths('len-2')).toEqual(expected(1, 2));
    expect(lengths('len-4')).toEqual(expected(3, 4));

    await dispatchWorker(toWorker.SAVE_NOW);
    await dispatchWorker(toWorker.LOAD_SAVE, { leagueId });
    expect(lengths('len-2')).toEqual(expected(1, 2));
    expect(lengths('len-4')).toEqual(expected(3, 4));
  }, 600000);

  it('loading an older save never restores a year the contract already ran down', async () => {
    // The exact durability shape: the decremented contract holds 1 year, the
    // legacy mirror still says 2, and the contract has no baseAnnual key.
    const template = cache.getPlayersByTeam(USER)[1];
    const stale = {
      ...JSON.parse(JSON.stringify(template)),
      id: 'old-save-1',
      teamId: USER,
      status: 'active',
      years: 2,
      yearsTotal: 2,
      baseAnnual: 2.2,
      signingBonus: 0,
      contract: { years: 1, yearsTotal: 2, salary: 2.2, amount: 2.2 },
    };
    await Players.saveBulk([stale]);
    await dispatchWorker(toWorker.LOAD_SAVE, { leagueId });
    const loaded = cache.getPlayer('old-save-1');
    expect(loaded.contract).toMatchObject({ years: 1, yearsRemaining: 1, yearsTotal: 2 });
    expect(loaded.years).toBe(1);
    expect(loaded.yearsTotal).toBe(2);
  }, 240000);
});
