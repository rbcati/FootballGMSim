/**
 * PR G — user FA offer flow through the real worker message path: an offer at
 * or above the ask GET_FREE_AGENTS displays is judged against exactly that ask
 * (the ledger snapshot equals the displayed annual / term / bonus), is never
 * "Low annual value", and is never rejected as "well below the player's
 * market" as free agency days advance. A short-term offer names the term.
 */
import 'fake-indexeddb/auto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { toWorker, toUI } from '../../src/worker/protocol.js';
import { cache } from '../../src/db/cache.js';
import { ensureDynastyMeta } from '../../src/core/dynasty-story.js';
import { PENDING_OFFER_STATUS } from '../../src/core/freeAgency/pendingOffers.js';

const SLOT_KEY = 'save_slot_1';
const USER_TEAM_ID = 0;
const BOOT_TIMEOUT_MS = 180_000;
const TEST_TIMEOUT_MS = 120_000;
const BANNED = /Low annual value|well below the player|materially below target/;

const waiters = new Map();
const notifications = [];
let msgSeq = 0;

function installSelfBridge() {
  globalThis.self = {
    onmessage: null,
    postMessage(msg) {
      if (msg?.type === toUI.NOTIFICATION) notifications.push(String(msg?.payload?.message ?? ''));
      if (msg?.id != null && waiters.has(msg.id)) {
        const resolve = waiters.get(msg.id);
        waiters.delete(msg.id);
        resolve(msg);
      }
    },
  };
}

function payloadOf(msg) {
  const p = msg?.payload;
  if (p && typeof p._jsonPayload === 'string') return JSON.parse(p._jsonPayload);
  return p;
}

function send(type, payload = {}, { timeoutMs = 60_000 } = {}) {
  const id = `prg-${++msgSeq}`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      waiters.delete(id);
      reject(new Error(`Timeout (${timeoutMs}ms) waiting for reply to ${type}`));
    }, timeoutMs);
    waiters.set(id, (msg) => {
      clearTimeout(timer);
      resolve(msg);
    });
    globalThis.self.onmessage({ data: { type, payload, id } });
  });
}

async function getFreeAgents() {
  const reply = await send(toWorker.GET_FREE_AGENTS, {});
  expect(reply.type).toBe(toUI.FREE_AGENT_DATA);
  return payloadOf(reply);
}

async function advanceFaDayAndRefresh() {
  globalThis.self.onmessage({ data: { type: toWorker.ADVANCE_FREE_AGENCY_DAY, payload: {} } });
  return getFreeAgents();
}

const ledgerRow = (playerId) => ensureDynastyMeta(cache.getMeta()).pendingOffers
  .filter((r) => String(r.playerId) === String(playerId) && Number(r.teamId) === USER_TEAM_ID)
  .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))[0];

function makeFreeAgentFromTeam(donorTeamId, { ovr = 92, age = 24 } = {}) {
  const donor = cache.getTeam(donorTeamId);
  const player = cache.getPlayersByTeam(donorTeamId).find((p) => p?.id != null);
  cache.updatePlayer(player.id, { teamId: null, status: 'free_agent', offers: [], ovr, age, morale: 70 });
  cache.updateTeam(donorTeamId, {
    rosterIds: (donor.rosterIds ?? []).filter((pid) => pid !== player.id),
    rosterCount: Math.max(0, Number(donor.rosterCount ?? 1) - 1),
  });
  return cache.getPlayer(player.id);
}

async function displayedAsk(playerId) {
  const fa = await getFreeAgents();
  const row = fa.freeAgents.find((p) => p.id === playerId);
  expect(row, `player ${playerId} missing from GET_FREE_AGENTS`).toBeTruthy();
  return {
    askAnnual: Number(row.demandProfile.askAnnual),
    askYears: Number(row.demandProfile.askYears),
    askBonus: Number(row.demandProfile.askBonus),
  };
}

beforeAll(async () => {
  installSelfBridge();
  await import('../../src/worker/worker.js');
  const ready = await send(toWorker.INIT, {}, { timeoutMs: BOOT_TIMEOUT_MS });
  expect(ready.type).toBe(toUI.READY);
  const boot = await send(
    toWorker.USE_SAFE_STARTER_LEAGUE,
    { slotKey: SLOT_KEY, options: { rngSeed: 20261213, userTeamId: USER_TEAM_ID, name: 'PR G Ask Parity' } },
    { timeoutMs: BOOT_TIMEOUT_MS },
  );
  expect(boot.type).toBe(toUI.FULL_STATE);
  cache.setMeta({
    phase: 'free_agency',
    freeAgencyState: { day: 1, maxDays: 5, complete: false },
    pendingOffers: [],
    contractMarketMemory: {},
    offseasonFaMovements: [],
  });
  cache.updateTeam(USER_TEAM_ID, { capRoom: 250 });
}, BOOT_TIMEOUT_MS);

afterAll(() => {
  delete globalThis.self;
});

describe('PR G: user offers are judged against the displayed ask', () => {
  let star;
  let shortTerm;

  it('the payload carries askAnnual / askYears / askBonus', async () => {
    star = makeFreeAgentFromTeam(2);
    shortTerm = makeFreeAgentFromTeam(3);
    const ask = await displayedAsk(star.id);
    expect(ask.askAnnual).toBeGreaterThan(0);
    expect(ask.askYears).toBeGreaterThanOrEqual(1);
    expect(Number.isFinite(ask.askBonus)).toBe(true);
  }, TEST_TIMEOUT_MS);

  it('an offer at 1.07x the displayed ask is not weak, and its snapshot equals the displayed ask', async () => {
    const ask = await displayedAsk(star.id);
    const contract = { baseAnnual: Math.round(ask.askAnnual * 1.07 * 10) / 10, yearsTotal: ask.askYears, signingBonus: ask.askBonus };
    const reply = await send(toWorker.SUBMIT_OFFER, { playerId: star.id, teamId: USER_TEAM_ID, contract });
    expect(reply.type).toBe(toUI.STATE_UPDATE);

    const row = ledgerRow(star.id);
    expect(row).toBeTruthy();
    expect(row.playerDemandSnapshot.baseAnnual).toBe(ask.askAnnual);
    expect(row.playerDemandSnapshot.yearsTotal).toBe(ask.askYears);
    expect(row.playerDemandSnapshot.signingBonus).toBe(ask.askBonus);
    expect(row.feedback.join(' ')).not.toMatch(BANNED);
    expect(row.feedback[0]).toMatch(/^Strong offer/);
  }, TEST_TIMEOUT_MS);

  it('an annual-meeting offer with a short term names the term, not annual value', async () => {
    const ask = await displayedAsk(shortTerm.id);
    expect(ask.askYears).toBeGreaterThan(1);
    const contract = { baseAnnual: Math.round(ask.askAnnual * 1.1 * 10) / 10, yearsTotal: 1, signingBonus: 0 };
    await send(toWorker.SUBMIT_OFFER, { playerId: shortTerm.id, teamId: USER_TEAM_ID, contract });
    const row = ledgerRow(shortTerm.id);
    expect(row.feedback[0]).toMatch(/^Term shortfall/);
    expect(row.feedback.join(' ')).not.toMatch(BANNED);
  }, TEST_TIMEOUT_MS);

  it('advancing free agency never rejects the above-ask offer as "well below the player\'s market"', async () => {
    for (let d = 0; d < 3 && cache.getMeta().phase === 'free_agency'; d += 1) {
      await advanceFaDayAndRefresh();
      const row = ledgerRow(star.id);
      const text = (row?.feedback ?? []).join(' ');
      expect(text).not.toMatch(BANNED);
      if (row?.status === PENDING_OFFER_STATUS.REJECTED) {
        // The only acceptable rejection is losing the player to another team.
        expect(text).toMatch(/signed with/);
      }
      if (row?.status !== PENDING_OFFER_STATUS.PENDING) break;
    }
    const starNotes = notifications.filter((n) => n.includes(star.name));
    for (const note of starNotes) expect(note).not.toMatch(BANNED);
    // The short-term bid may be rejected, but only for its term.
    const shortRow = ledgerRow(shortTerm.id);
    if (shortRow?.status === PENDING_OFFER_STATUS.REJECTED && !(shortRow.feedback ?? []).join(' ').includes('signed with')) {
      expect(shortRow.feedback[0]).toMatch(/term/);
    }
    expect((shortRow?.feedback ?? []).join(' ')).not.toMatch(BANNED);
  }, TEST_TIMEOUT_MS * 3);
});
