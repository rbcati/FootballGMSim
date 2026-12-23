/**
 * PR J2a — retirement dead cap, the over-cap reaction, and the weeks 1-10
 * AI-to-AI trade path, on a real worker and cache. Retirees are chosen by the
 * test; everything after that choice is the real offseason transition.
 */
import 'fake-indexeddb/auto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const chosen = vi.hoisted(() => ({ ids: [] }));
vi.mock('../../src/core/retirement-system.js', async (orig) => ({
  ...(await orig()),
  evaluateRetirements: (players) => ({
    retirements: players
      .filter((p) => chosen.ids.includes(p.id))
      .map((p) => ({ id: p.id, name: p.name, pos: p.pos, age: p.age, ovr: p.ovr, teamId: p.teamId, reason: 'age' })),
  }),
}));

import { cache } from '../../src/db/cache.js';
import { Transactions } from '../../src/db/index.js';
import { toUI, toWorker } from '../../src/worker/protocol.js';
import { generateSlottedRookieContract } from '../../src/core/contracts/rookieWageScale.js';
import { buildPickTradabilityContext, filterTradablePicks } from '../../src/core/draft/pickTradability.js';
import { getPlayerCapHit } from '../../src/core/teamValidation.js';
import { computeLegalityCapUsed, resolveAiTradeHardCap } from '../../src/core/trade-logic.js';

const USER = 0;
const waiters = new Map();
let notices = [];
let sequence = 0;
let worker;

function send(type, payload = {}) {
  const id = `prj2a-${++sequence}`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { waiters.delete(id); reject(new Error(`Timed out waiting for ${type}`)); }, 120_000);
    waiters.set(id, (message) => { clearTimeout(timer); resolve(message); });
    globalThis.self.onmessage({ data: { type, payload, id } });
  });
}

beforeAll(async () => {
  globalThis.self = {
    onmessage: null,
    postMessage(message) {
      if (message.type === toUI.NOTIFICATION) notices.push(message.payload);
      if (waiters.has(message.id)) {
        const resolve = waiters.get(message.id);
        waiters.delete(message.id);
        resolve(message);
      }
    },
  };
  worker = await import('../../src/worker/worker.js');
  await send(toWorker.INIT);
  expect((await send(toWorker.USE_SAFE_STARTER_LEAGUE, {
    slotKey: 'save_slot_1',
    options: { rngSeed: 1684, userTeamId: USER, salaryCap: 301.2, name: 'PR J2a' },
  })).type).toBe(toUI.FULL_STATE);
}, 180_000);

beforeEach(() => { notices = []; });
afterAll(() => { delete globalThis.self; });

const vet = (baseAnnual, signingBonus, years, yearsTotal) => ({ baseAnnual, signingBonus, years, yearsRemaining: years, yearsTotal });
const setContract = (player, contract, patch = {}) => cache.updatePlayer(player.id, { contract, extensionDecision: null, ...patch });
const roster = (teamId) => cache.getPlayersByTeam(teamId);
const hardCap = () => resolveAiTradeHardCap(cache.getMeta());
const capRoom = (teamId) => hardCap() - computeLegalityCapUsed(cache.getTeam(teamId), roster(teamId));
/** Set this year's dead cap so the team has exactly `room` left. */
function setRoom(teamId, room) {
  const team = cache.getTeam(teamId);
  cache.updateTeam(teamId, { deadCap: Number(team.deadCap ?? 0) + capRoom(teamId) - room });
}

describe('accrueRetirementDeadCap', () => {
  const meta = { phase: 'offseason_resign' };
  const book = (patch) => {
    const player = { ...roster(4)[0], extensionDecision: null, ...patch };
    cache.updateTeam(4, { deadCap: 0, deadMoneyNextYear: 0 });
    const booked = worker.accrueRetirementDeadCap(player, meta);
    expect(cache.getTeam(4).deadCap).toBeCloseTo(booked, 9);
    expect(cache.getTeam(4).deadMoneyNextYear).toBe(0);
    return booked;
  };

  it('leaves out the season just played', () => {
    expect(book({ contract: vet(10, 12, 3, 4) })).toBeCloseTo(6, 9);
  });

  it('keeps every year of a deal signed this same offseason', () => {
    expect(book({ contract: vet(10, 12, 4, 4), extensionDecision: 'extended' })).toBeCloseTo(12, 9);
    expect(book({ contract: vet(10, 12, 4, 4), extensionDecision: 'deferred' })).toBeCloseTo(9, 9);
  });

  it('books nothing in the final contract year, without a bonus, or without a team', () => {
    expect(book({ contract: vet(10, 12, 1, 4) })).toBe(0);
    expect(book({ contract: vet(10, 0, 3, 4) })).toBe(0);
    expect(book({ contract: vet(10, 12, 3, 4), teamId: null })).toBe(0);
  });

  it('uses the proration window of a rookie-scale bonus', () => {
    const rookie = generateSlottedRookieContract(1, { round: 1, draftLeagueYear: 2026, economy: cache.getMeta().economy });
    const drafted = rookie?.contract ?? rookie;
    expect(drafted.signingBonus).toBeGreaterThan(0);
    const annual = drafted.signingBonus / drafted.bonusProrationYears;
    // Rookie year just played: every later proration year is left.
    expect(book({ contract: drafted })).toBeCloseTo(annual * (drafted.bonusProrationYears - 1), 9);
    const lastYear = { ...drafted, years: 1, yearsRemaining: 1, baseAnnual: drafted.nonProratedSalaryByYear.at(-1) };
    expect(book({ contract: lastYear })).toBe(0);
  });
});

describe('resolveRetirementDeadCap', () => {
  const row = (teamId, deadCap) => ({ teamId, name: 'Old Pro', pos: 'QB', deadCap });

  it('brings an over-cap AI team back under and leaves unaffected teams alone', async () => {
    setRoom(6, -4);
    setRoom(7, -4);
    const otherTeam = structuredClone(roster(7));
    await worker.resolveRetirementDeadCap([row(6, 12)], cache.getMeta());
    expect(capRoom(6)).toBeGreaterThanOrEqual(0);
    expect(cache.getTeam(6).capRoom).toBeCloseTo(capRoom(6), 1);
    expect(roster(7)).toEqual(otherTeam);
    expect(capRoom(7)).toBeCloseTo(-4, 6);
    expect(notices).toEqual([]);
    setRoom(7, 20);
  });

  it('changes nothing for an AI team that still fits under the cap', async () => {
    setRoom(8, 2);
    const before = structuredClone({ team: cache.getTeam(8), roster: roster(8) });
    await worker.resolveRetirementDeadCap([row(8, 5)], cache.getMeta());
    expect({ team: cache.getTeam(8), roster: roster(8) }).toEqual(before);
  });

  it('tells the user what was charged and never touches the user roster', async () => {
    setRoom(USER, -3);
    const before = structuredClone({ team: cache.getTeam(USER), roster: roster(USER) });
    await worker.resolveRetirementDeadCap([row(USER, 7.5)], cache.getMeta());
    expect({ team: cache.getTeam(USER), roster: roster(USER) }).toEqual(before);
    expect(notices).toHaveLength(1);
    expect(notices[0].level).toBe('warn');
    expect(notices[0].message).toContain('$7.5M');
    expect(notices[0].message).toContain('Old Pro (QB, $7.5M)');
    expect(notices[0].message).toContain('$3.0M over the cap. No one was cut');

    setRoom(USER, 11);
    await worker.resolveRetirementDeadCap([row(USER, 7.5)], cache.getMeta());
    expect(notices[1].message).toContain('Cap room is now $11.0M');
  });
});

describe('executeAiTradePackage (weeks 1-10 AI trades)', () => {
  const A = 10;
  const B = 11;
  const bonusDeal = vet(4, 12, 3, 4); // $7M hit; $3M dead this year, $6M next year
  let star;
  let depth;

  beforeEach(() => {
    cache.setMeta({ phase: 'regular' });
    for (const teamId of [A, B]) cache.updateTeam(teamId, { deadCap: 0, deadMoneyNextYear: 0 });
    star = roster(B)[0];
    depth = roster(A)[0];
    setContract(star, bonusDeal);
    setContract(depth, vet(2, 0, 2, 2));
  });

  const deal = (extra = {}) => ({ teamAId: A, teamBId: B, playerId: star.id, offeredPlayers: [{ id: depth.id }], offeredPicks: [], ...extra });
  const snapshot = () => structuredClone({ a: cache.getTeam(A), b: cache.getTeam(B), rosterA: roster(A), rosterB: roster(B) });

  it('books each side\'s dead cap and refreshes both cap totals on a legal deal', () => {
    setContract(depth, vet(1, 8, 2, 4)); // $3M hit; $2M dead this year, $2M next year
    setRoom(A, 30);
    setRoom(B, 30);
    const before = { a: cache.getTeam(A).deadCap, b: cache.getTeam(B).deadCap };
    expect(worker.executeAiTradePackage(deal(), null)).toBe(true);

    expect(cache.getPlayer(star.id).teamId).toBe(A);
    expect(cache.getPlayer(depth.id).teamId).toBe(B);
    expect(cache.getTeam(A).deadCap).toBeCloseTo(before.a + 2, 1);
    expect(cache.getTeam(A).deadMoneyNextYear).toBeCloseTo(2, 6);
    expect(cache.getTeam(B).deadCap).toBeCloseTo(before.b + 3, 1);
    expect(cache.getTeam(B).deadMoneyNextYear).toBeCloseTo(6, 6);
    expect(cache.getTeam(A).capRoom).toBeCloseTo(30 + 3 - 7 - 2, 1);
    expect(cache.getTeam(B).capRoom).toBeCloseTo(30 + 7 - 3 - 3, 1);
  });

  it('refuses a deal that fits on base salary but not once the prorated bonus is counted', () => {
    // Base salary only: 2 out, 4 in, room 3 -> fits. Real hit is 7 -> $2M over.
    setRoom(A, 3);
    setRoom(B, 30);
    const before = snapshot();
    expect(worker.executeAiTradePackage(deal(), null)).toBe(false);
    expect(snapshot()).toEqual(before);
  });

  it('refuses a deal that fits until the sending team\'s dead cap is counted', () => {
    // Team B: 7 out, 5 in -> $2M better off, but $3M of dead cap lands on it.
    setContract(depth, vet(5, 0, 2, 2));
    setRoom(A, 30);
    setRoom(B, 0.5);
    const before = snapshot();
    expect(worker.executeAiTradePackage(deal(), null)).toBe(false);
    expect(snapshot()).toEqual(before);
    setRoom(B, 1.5);
    expect(worker.executeAiTradePackage(deal(), null)).toBe(true);
    expect(capRoom(B)).toBeGreaterThanOrEqual(0);
  });

  it('checks and books a player-for-pick deal', () => {
    const ctx = buildPickTradabilityContext(cache.getMeta());
    const pick = filterTradablePicks(cache.getTeam(A).picks, ctx)[0];
    expect(pick).toBeTruthy();
    setRoom(B, 5);
    setRoom(A, 6);
    const trade = deal({ offeredPlayers: [], offeredPicks: [pick] });
    expect(worker.executeAiTradePackage(trade, ctx)).toBe(false);
    expect(cache.getTeam(A).picks.some((pk) => pk.id === pick.id)).toBe(true);

    setRoom(A, 8);
    expect(worker.executeAiTradePackage(trade, ctx)).toBe(true);
    expect(cache.getTeam(B).picks.some((pk) => pk.id === pick.id)).toBe(true);
    expect(cache.getTeam(A).capRoom).toBeCloseTo(1, 1);
    expect(cache.getTeam(B).capRoom).toBeCloseTo(5 + 7 - 3, 1);
  });
});

describe('illegal extensions sent straight to the worker', () => {
  it('are still refused for cap room, with no contract change', async () => {
    cache.setMeta({ phase: 'offseason_resign' });
    const accepted = [];
    for (const p of roster(USER)) {
      const quote = (await send(toWorker.GET_EXTENSION_QUOTE, { playerId: p.id, teamId: USER })).payload;
      if (quote.canCommit && quote.capHitDelta > 0.5) { accepted.push({ p, terms: quote.terms }); break; }
    }
    expect(accepted).toHaveLength(1);
    const [{ p, terms }] = accepted;
    cache.updateTeam(USER, { capRoom: 0 });
    const contractBefore = structuredClone(cache.getPlayer(p.id).contract);
    const quote = (await send(toWorker.GET_EXTENSION_QUOTE, { playerId: p.id, teamId: USER })).payload;
    expect(quote).toMatchObject({ canCommit: false, blockCode: 'CAP_ROOM' });
    const reply = await send(toWorker.EXTEND_CONTRACT, { playerId: p.id, teamId: USER, contract: terms });
    expect(reply.payload).toMatchObject({ status: 'declined', rejectionCode: 'CAP_ROOM' });
    expect(cache.getPlayer(p.id).contract).toEqual(contractBefore);
  }, 60_000);
});

// Runs last: it moves the shared league on to free agency.
describe('offseason transition', () => {
  it('books retirees on their team, removes their cap hit and never cuts the user', async () => {
    cache.setMeta({ phase: 'offseason_resign' });
    cache.updateTeam(USER, { deadCap: 0, deadMoneyNextYear: 0 });
    const [played, extended, plain, finalYear, ...others] = roster(USER);
    // Give everyone else a deal that cannot expire, so any departure would be a cut.
    for (const p of others) setContract(p, vet(2, 0, 3, 3));
    setContract(played, vet(5, 400, 3, 4)); // $200M left: pushes the user over the cap
    setContract(extended, vet(5, 10, 5, 5), { extensionDecision: 'extended' });
    setContract(plain, vet(5, 0, 3, 3));
    setContract(finalYear, vet(5, 20, 1, 4));
    chosen.ids = [played.id, extended.id, plain.id, finalYear.id];
    const seasonId = cache.getMeta().currentSeasonId;

    expect((await send(toWorker.ADVANCE_OFFSEASON)).type).toBe(toUI.OFFSEASON_PHASE);
    chosen.ids = [];

    const team = cache.getTeam(USER);
    expect(team.deadCap).toBeCloseTo(210, 6);
    expect(team.deadMoneyNextYear).toBe(0);
    // No retiree salary is left in the stored totals.
    const hits = roster(USER).reduce((sum, p) => sum + getPlayerCapHit(p), 0);
    expect(team.capUsed).toBeCloseTo(hits + 210, 1);
    expect(team.capRoom).toBeLessThan(0);

    for (const p of others) expect(cache.getPlayer(p.id).teamId, p.name).toBe(USER);
    const rows = await Transactions.bySeason(seasonId);
    expect(rows.filter((t) => t.type === 'RELEASE' && Number(t.teamId) === USER)).toEqual([]);
    const bookedOn = (p) => rows.find((t) => t.type === 'RETIREMENT' && t.details.playerId === p.id).details.deadCap;
    expect([played, extended, plain, finalYear].map(bookedOn)).toEqual([200, 10, 0, 0]);

    const notice = notices.find((n) => n.message.startsWith('Retirement dead cap'));
    expect(notice.message).toContain('$210.0M');
    expect(notice.message).toContain(played.name);
    expect(notice.message).toContain(extended.name);
    expect(notice.message).not.toContain(plain.name);
    expect(notice.message).toContain('over the cap. No one was cut');
  }, 120_000);
});
