/**
 * PR J2a — an AI team a few thousand dollars over the cap locked the save.
 *
 * Rookie-scale hits are tracked to the dollar. AI cap management compared the
 * team total rounded to the cent, so a team up to about $5,000 over counted as
 * legal and was left alone, while the pre-advance check compares the exact
 * total and refused to start the season. Real worker and cache.
 */
import 'fake-indexeddb/auto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cache } from '../../src/db/cache.js';
import { Transactions } from '../../src/db/index.js';
import AiLogic from '../../src/core/ai-logic.js';
import { toUI, toWorker } from '../../src/worker/protocol.js';
import { generateSlottedRookieContract } from '../../src/core/contracts/rookieWageScale.js';
import { getPlayerCapHit, validateLeagueTeamLegality } from '../../src/core/teamValidation.js';
import { computeLegalityCapUsed } from '../../src/core/trade-logic.js';

const waiters = new Map();
let sequence = 0;

function send(type, payload = {}) {
  const id = `prj2a-round-${++sequence}`;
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
      const resolve = waiters.get(message.id);
      waiters.delete(message.id);
      resolve?.(message);
    },
  };
  await import('../../src/worker/worker.js');
  await send(toWorker.INIT);
  expect((await send(toWorker.USE_SAFE_STARTER_LEAGUE, {
    slotKey: 'save_slot_1',
    options: { rngSeed: 1684, userTeamId: 0, salaryCap: 301.2, name: 'PR J2a rounding' },
  })).type).toBe(toUI.FULL_STATE);
  cache.setMeta({ phase: 'preseason' });
  await AiLogic.executeAICutdowns({});
  await AiLogic.ensureMinimumRosters({ rosterTarget: 'regular' });
}, 180_000);

afterAll(() => { delete globalThis.self; });

const hardCap = () => Number(cache.getMeta().economy.currentSalaryCap);
const over = (teamId) => computeLegalityCapUsed(cache.getTeam(teamId), cache.getPlayersByTeam(teamId)) - hardCap();
const dollarsOver = (teamId) => Math.round(over(teamId) * 1e6);
const refused = (teamId) => validateLeagueTeamLegality({
  teams: [cache.getTeam(teamId)], players: cache.getAllPlayers(), phase: 'preseason', hardCap: hardCap(),
}).issues.some((issue) => issue.code === 'cap_limit');
const moveCount = async (teamId) => (await Transactions.loadRecent(4000))
  .filter((t) => Number(t.teamId) === teamId && ['RESTRUCTURE', 'RELEASE'].includes(t.type)).length;

/**
 * Put a team exactly `dollars` over the cap with no dead cap: one rookie-scale
 * deal carries the odd dollars, one veteran deal takes up the rest of the room.
 */
function setDollarsOver(teamId, dollars) {
  cache.updateTeam(teamId, { deadCap: 0, deadMoneyNextYear: 0 });
  const [veteran, rookie] = cache.getPlayersByTeam(teamId).slice()
    .sort((a, b) => getPlayerCapHit(b) - getPlayerCapHit(a));
  const generated = generateSlottedRookieContract(200, { round: 7, draftLeagueYear: 2026, economy: cache.getMeta().economy });
  const deal = generated.contract ?? generated;
  const hitDollars = Math.round(getPlayerCapHit({ contract: deal }) * 1e6);
  const extra = (((dollars - hitDollars) % 10_000) + 10_000) % 10_000;
  cache.updatePlayer(rookie.id, {
    contract: { ...deal, signingBonus: deal.signingBonus + (extra * deal.bonusProrationYears) / 1e6 },
  });
  const veteranHit = getPlayerCapHit(cache.getPlayer(veteran.id)) - over(teamId) + dollars / 1e6;
  cache.updatePlayer(veteran.id, {
    contract: { baseAnnual: Math.round(veteranHit * 100) / 100, signingBonus: 0, years: 3, yearsTotal: 3 },
  });
  expect(dollarsOver(teamId)).toBe(dollars);
  expect(cache.getTeam(teamId).deadCap).toBe(0);
}

describe('AI cap management on a team a few dollars over', () => {
  it.each([[18, 2653], [19, 3270], [21, 2], [22, 4999]])('team %i, $%i over: one move makes it legal', async (teamId, dollars) => {
    setDollarsOver(teamId, dollars);
    expect(refused(teamId)).toBe(true);
    const movesBefore = await moveCount(teamId);
    const result = await AiLogic.executeAICapManagement({ teamIds: [teamId] });
    expect(result.failures).toEqual([]);
    expect(refused(teamId)).toBe(false);
    expect(over(teamId)).toBeLessThanOrEqual(0);
    expect(await moveCount(teamId)).toBe(movesBefore + 1);
  });

  it('counts odd dollars that come from dead cap too', async () => {
    setDollarsOver(23, -1000);
    cache.updateTeam(23, { deadCap: 0.004 });
    expect(refused(23)).toBe(true);
    await AiLogic.executeAICapManagement({ teamIds: [23] });
    expect(refused(23)).toBe(false);
  });

  it('leaves a team alone when it is just under the cap', async () => {
    setDollarsOver(24, -2);
    const before = structuredClone(cache.getPlayersByTeam(24));
    const movesBefore = await moveCount(24);
    await AiLogic.executeAICapManagement({ teamIds: [24] });
    expect(cache.getPlayersByTeam(24)).toEqual(before);
    expect(await moveCount(24)).toBe(movesBefore);
  });
});

it('the season starts with an AI team $2,653 over in preseason', async () => {
  setDollarsOver(20, 2653);
  expect(refused(20)).toBe(true);
  const reply = await send(toWorker.ADVANCE_WEEK, { skipUserGame: true });
  expect(reply.type, reply.payload?.message).toBe(toUI.WEEK_COMPLETE);
  expect(cache.getMeta().phase).toBe('regular');
  for (const team of cache.getAllTeams()) expect(dollarsOver(team.id), team.abbr).toBeLessThanOrEqual(0);
}, 60_000);
