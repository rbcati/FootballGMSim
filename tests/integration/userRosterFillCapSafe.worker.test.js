/**
 * "Fill roster to minimum" is strictly cap-safe (PR #1809).
 *
 * The fill signs minimum-contract players toward 53 but never goes over the
 * cap and never restructures or releases the user's contracts. When cap room
 * stops it short it says exactly how much more space the remaining minimum
 * contracts need; after the user frees that space (here: a release) the same
 * fill completes the roster. Preseason cannot be left below 53.
 */
import 'fake-indexeddb/auto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadWorkerModule, dispatchWorker } from '../../src/testSupport/dynastySoakRunner.js';
import { cache } from '../../src/db/cache.js';
import AiLogic from '../../src/core/ai-logic.js';
import { getActiveCapHit } from '../../src/core/contracts/contractObligations.js';
import { toWorker, toUI } from '../../src/worker/protocol.js';

const USER = 0;
const notifications = [];

beforeAll(async () => {
  await loadWorkerModule();
  globalThis.__dynastySoakBroadcast = (msg) => {
    if (msg?.type === toUI.NOTIFICATION) notifications.push(String(msg.payload?.message ?? ''));
  };
  await dispatchWorker(toWorker.INIT);
  await dispatchWorker(toWorker.USE_SAFE_STARTER_LEAGUE, { slotKey: 'save_slot_1', options: { rngSeed: 2468, userTeamId: USER, name: 'Cap Safe Fill' } }, { timeoutMs: 180000 });
}, 240000);

afterAll(() => { delete globalThis.__dynastySoakBroadcast; });

const roster = () => cache.getPlayersByTeam(USER).slice().sort((a, b) => String(a.id).localeCompare(String(b.id)));

describe('user roster fill under a tight cap', () => {
  it('stops at the cap with the exact shortfall, then completes after the user frees room', async () => {
    cache.setMeta({ phase: 'preseason', currentWeek: 1 });
    // 49 players on the roster; the 4 released ones become minimum-salary free agents.
    for (const player of roster().slice(49)) {
      cache.updatePlayer(player.id, { teamId: null, status: 'free_agent', ovr: 55, potential: 55, age: 27, contract: { baseAnnual: 0.8, signingBonus: 0, years: 1, yearsRemaining: 1, yearsTotal: 1 } });
    }
    expect(roster()).toHaveLength(49);
    // Leave room for exactly one minimum contract (plus change).
    const star = roster()[0];
    const room = AiLogic.authoritativeCapRoom(USER);
    const starHit = Number(getActiveCapHit(star) ?? 0);
    const starContract = { baseAnnual: starHit + room - 1.0, signingBonus: 0, years: 1, yearsRemaining: 1, yearsTotal: 1 };
    cache.updatePlayer(star.id, { contract: starContract });
    expect(AiLogic.authoritativeCapRoom(USER)).toBeCloseTo(1.0, 1);

    // Preseason cannot be left below 53.
    await expect(dispatchWorker(toWorker.ADVANCE_WEEK, { skipUserGame: true })).rejects.toThrow(/Roster minimum not met/);

    notifications.length = 0;
    await dispatchWorker(toWorker.FILL_ROSTER_TO_MINIMUM, { teamId: USER }, { timeoutMs: 120000 });
    const afterFirst = roster().length;
    expect(afterFirst).toBe(50);
    expect(AiLogic.authoritativeCapRoom(USER)).toBeGreaterThanOrEqual(-0.01);
    const shortfall = AiLogic.rosterFillCapShortfall(USER);
    expect(shortfall).toMatchObject({ remainingSlots: 3 });
    expect(shortfall.needed).toBeCloseTo(shortfall.remainingSlots * shortfall.perSlot - shortfall.capRoom, 1);
    expect(shortfall.needed).toBeGreaterThan(0);
    const message = notifications.find((m) => /\(50\/53\)/.test(m));
    expect(message).toMatch(new RegExp(`Need \\$${shortfall.needed.toFixed(1)}M more cap space to sign the remaining 3 players`));
    expect(message).toMatch(/Release or restructure a player, then run the fill again/);
    // Cap-safe: the user's own contracts were not restructured.
    expect(cache.getPlayer(star.id).contract).toMatchObject({ baseAnnual: starContract.baseAnnual, signingBonus: 0, years: 1 });

    // The user frees room (releases the expensive 1-year contract) and re-runs the fill.
    const released = await dispatchWorker(toWorker.RELEASE_PLAYER, { playerId: star.id, teamId: USER }, { timeoutMs: 120000 });
    expect(released.type).toBe(toUI.STATE_UPDATE);
    notifications.length = 0;
    await dispatchWorker(toWorker.FILL_ROSTER_TO_MINIMUM, { teamId: USER }, { timeoutMs: 120000 });
    expect(roster()).toHaveLength(53);
    expect(AiLogic.rosterFillCapShortfall(USER)).toMatchObject({ remainingSlots: 0, needed: 0 });
    expect(notifications.find((m) => /\(53\/53\)/.test(m))).not.toMatch(/Need \$/);
    expect(AiLogic.authoritativeCapRoom(USER)).toBeGreaterThanOrEqual(-0.01);
  }, 300000);

  it('signs league-minimum players before anyone priced above the minimum', async () => {
    expect(roster()).toHaveLength(53);
    // Open 4 slots with plenty of cap room.
    for (const player of roster().slice(-4)) {
      await dispatchWorker(toWorker.RELEASE_PLAYER, { playerId: player.id, teamId: USER }, { timeoutMs: 120000 });
    }
    expect(roster()).toHaveLength(49);
    const template = roster()[0];
    for (const player of cache.getAllPlayers().filter((p) => p.teamId == null && p.status === 'free_agent')) {
      cache.updatePlayer(player.id, { status: 'retired', retired: true });
    }
    // Three high-OVR free agents the market prices above the minimum, at the
    // positions the fill wants most, and four replacement-level players.
    const stars = ['QB', 'WR', 'CB'].map((pos, i) => ({ ...JSON.parse(JSON.stringify(template)), id: `price-star-${i}`, pos, ovr: 86, potential: 88, age: 26 }));
    const depth = ['OL', 'DL', 'LB', 'S'].map((pos, i) => ({ ...JSON.parse(JSON.stringify(template)), id: `price-min-${i}`, pos, ovr: 48, potential: 50, age: 29 }));
    for (const fa of [...stars, ...depth]) {
      cache.setPlayer({ ...fa, teamId: null, status: 'free_agent', retired: false, offers: [], contract: { baseAnnual: 0.8, signingBonus: 0, years: 1, yearsTotal: 1 } });
    }
    const minHit = AiLogic.rosterFillCapShortfall(USER).perSlot;

    await dispatchWorker(toWorker.FILL_ROSTER_TO_MINIMUM, { teamId: USER }, { timeoutMs: 120000 });

    expect(roster()).toHaveLength(53);
    const signed = roster().filter((p) => String(p.id).startsWith('price-'));
    expect(signed.map((p) => p.id).sort()).toEqual(depth.map((p) => p.id).sort());
    for (const p of signed) expect(Number(getActiveCapHit(p))).toBeLessThanOrEqual(minHit + 0.01);
  }, 300000);
});
