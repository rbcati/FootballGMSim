/**
 * PR L2b worker/UI truth, against the real worker + fake IndexedDB, as Buffalo
 * (team id 0):
 *   - the Re-Signing table, the extension modal and the offer check all read one
 *     ask, and looking at it never moves the live simulation RNG;
 *   - a cap shortfall names the season whose cap is checked;
 *   - a saved Game Plan is in the view state, also after a reload;
 *   - a new save is already on the current schema, and a legacy one still
 *     migrates and says so.
 */
import 'fake-indexeddb/auto';
import { beforeAll, describe, expect, it } from 'vitest';
import { cache } from '../../src/db/cache.js';
import { Utils } from '../../src/core/utils.js';
import { DEFAULT_TEAMS } from '../../src/data/default-teams.js';
import { CURRENT_SAVE_SCHEMA_VERSION } from '../../src/state/saveSchema.js';
import { dispatchWorker, loadWorkerModule } from '../../src/testSupport/dynastySoakRunner.js';
import { toUI, toWorker } from '../../src/worker/protocol.js';

const USER = 0;
const YEAR = 2026;
const notes = [];
const payloadOf = (msg) => (msg?.payload?._jsonPayload ? JSON.parse(msg.payload._jsonPayload) : msg?.payload);
const send = async (type, payload = {}) => {
  const reply = await dispatchWorker(type, payload, { timeoutMs: 60_000 });
  expect(reply.type, JSON.stringify(reply.payload ?? null)).not.toBe(toUI.ERROR);
  return payloadOf(reply);
};
const viewTeam = async () => (await send(toWorker.REQUEST_FULL_STATE)).teams.find((team) => team.id === USER);
const price = ({ years, yearsTotal, baseAnnual, signingBonus, guaranteedPct }) => ({ years, yearsTotal, baseAnnual, signingBonus, guaranteedPct });

/** dispatchWorker does not wait for EXTENSION_ASK replies, so this one is sent directly. */
let resolveAsk = null;
const modalAsk = (playerId) => new Promise((resolve) => {
  resolveAsk = resolve;
  globalThis.self.onmessage({ data: { type: toWorker.GET_EXTENSION_ASK, payload: { playerId } } });
});

let leagueId;
beforeAll(async () => {
  await loadWorkerModule();
  // Keep every toast: dispatchWorker only returns the reply it waits for.
  const post = globalThis.self.postMessage;
  globalThis.self.postMessage = (msg, ...rest) => {
    if (msg?.type === toUI.NOTIFICATION) notes.push(String(payloadOf(msg)?.message ?? ''));
    if (msg?.type === toUI.EXTENSION_ASK) resolveAsk?.(payloadOf(msg).ask);
    return post.call(globalThis.self, msg, ...rest);
  };
  await send(toWorker.INIT);
  const boot = await dispatchWorker(toWorker.NEW_LEAGUE, {
    teams: DEFAULT_TEAMS, slotKey: 'save_slot_1', options: { year: YEAR, rngSeed: 1850, userTeamId: USER, salaryCap: 500 },
  }, { timeoutMs: 180_000 });
  leagueId = payloadOf(boot).activeLeagueId;
}, 240_000);

describe.sequential('PR L2b worker state parity', { timeout: 60_000 }, () => {
  it('creates a save on the current schema, so its first reload reports no upgrade', async () => {
    expect(cache.getMeta().saveVersion).toBe(CURRENT_SAVE_SCHEMA_VERSION);
    await send(toWorker.SAVE_NOW);
    notes.length = 0;

    await send(toWorker.LOAD_SAVE, { leagueId });

    expect(cache.getMeta().saveVersion).toBe(CURRENT_SAVE_SCHEMA_VERSION);
  });

  it('still migrates a legacy save with no version, and says so', async () => {
    cache.setMeta({ saveVersion: undefined, dynastyMilestoneLog: undefined });
    await send(toWorker.SAVE_NOW);
    notes.length = 0;

    await send(toWorker.LOAD_SAVE, { leagueId });

    expect(notes.some((note) => /migrated from schema v0/i.test(note)), notes.join(' | ')).toBe(true);
    expect(notes.some((note) => note.startsWith('['))).toBe(false);
    expect(cache.getMeta().saveVersion).toBe(CURRENT_SAVE_SCHEMA_VERSION);
  });

  it('shows the saved Game Plan, also after a reload', async () => {
    expect((await viewTeam()).strategies).not.toHaveProperty('gamePlan');
    globalThis.self.onmessage({ data: { type: toWorker.UPDATE_STRATEGY, payload: {
      offSchemeId: 'SMASHMOUTH', defSchemeId: 'COVER_2', gamePlan: { runPassBalance: 69 },
    } } });
    expect((await viewTeam()).strategies.gamePlan).toMatchObject({ runPassBalance: 69 });

    await send(toWorker.SAVE_NOW);
    await send(toWorker.LOAD_SAVE, { leagueId });

    expect((await viewTeam()).strategies.gamePlan).toMatchObject({ runPassBalance: 69 });
  });

  it('quotes one ask in the table, the modal and the offer check without touching the sim RNG', async () => {
    expect((await viewTeam()).roster.some((player) => 'extensionAsk' in player)).toBe(false);
    cache.setMeta({ phase: 'offseason_resign' });
    // One player whose personality is not stored yet: it is normally rolled.
    const [expiring] = cache.getPlayersByTeam(USER).filter((player) => Number(player.contract?.years ?? 0) <= 1);
    const { personalityProfile } = cache.getPlayer(expiring.id);
    cache.updatePlayer(expiring.id, { personalityProfile: undefined });
    Utils.setSeed(4242);
    const liveSeed = Utils.getSeed();

    const table = (await viewTeam()).roster.filter((player) => player.extensionAsk);
    expect(table.length).toBeGreaterThan(3);
    expect(table.some((player) => player.id === expiring.id)).toBe(true);
    for (const player of table) {
      const ask = await modalAsk(player.id);
      const quote = await send(toWorker.GET_EXTENSION_QUOTE, { playerId: player.id, teamId: USER });
      expect(price(ask), player.name).toEqual(price(player.extensionAsk));
      expect(price(quote.terms), player.name).toEqual(price(player.extensionAsk));
      expect(quote.capYear).toBe(YEAR);
    }

    expect(Utils.getSeed()).toBe(liveSeed);
    // View-only: the ask is not stored on the player.
    expect(cache.getPlayersByTeam(USER).some((player) => 'extensionAsk' in player)).toBe(false);
    cache.updatePlayer(expiring.id, { personalityProfile });
  });

  it('accepts exactly the ask it listed', async () => {
    const player = (await viewTeam()).roster.find((row) => row.extensionAsk && row.ovr >= 70);
    const quote = await send(toWorker.GET_EXTENSION_QUOTE, { playerId: player.id, teamId: USER });
    expect(quote.canCommit, quote.blockReason).toBe(true);
    const response = await send(toWorker.EXTEND_CONTRACT, { playerId: player.id, teamId: USER, contract: player.extensionAsk });
    expect(response.status).toBe('accepted');
  });

  it('keeps every ask the same across a reload', async () => {
    const asks = async () => Object.fromEntries((await viewTeam()).roster
      .filter((player) => player.extensionAsk).map((player) => [player.id, price(player.extensionAsk)]));
    const before = await asks();
    await send(toWorker.SAVE_NOW);
    await send(toWorker.LOAD_SAVE, { leagueId });
    Utils.setSeed(99);
    expect(await asks()).toEqual(before);
  });

  it('names the season whose cap is short', async () => {
    const player = (await viewTeam()).roster.filter((row) => row.extensionAsk)
      .sort((a, b) => b.extensionAsk.baseAnnual - a.extensionAsk.baseAnnual)[0];
    cache.updateTeam(USER, { capRoom: 0 });
    // A contract that already costs nothing makes the whole new deal extra cap.
    cache.updatePlayer(player.id, { contract: { ...cache.getPlayer(player.id).contract, baseAnnual: 0, signingBonus: 0 } });

    const quote = await send(toWorker.GET_EXTENSION_QUOTE, { playerId: player.id, teamId: USER });

    expect(quote).toMatchObject({ canCommit: false, blockCode: 'CAP_ROOM', capYear: YEAR });
    expect(quote.blockReason).toMatch(/^Current-season \(2026\) cap room short by \$/);
  });
});
