/**
 * Free-agent multi-year terms survive Start Season (PR #1809 playtest item 4).
 *
 * Reproduced: the Free Agency offer form submits { baseAnnual, yearsTotal,
 * signingBonus } with no years/yearsRemaining. The signing committed that
 * contract as-is, so readers (normalizeContractDetails, load repair, the
 * expiry step's contractYears) fell back to the signed player's stale legacy
 * mirror player.years from his expired deal (1): a 3y/4y signing showed
 * "YEARS 1 (EXP)" after Start Season + reload and would be released as
 * expiring the next offseason. The commit point now writes the agreed term.
 */
import 'fake-indexeddb/auto';
import { beforeAll, describe, expect, it } from 'vitest';
import { loadWorkerModule, dispatchWorker } from '../../src/testSupport/dynastySoakRunner.js';
import { cache } from '../../src/db/cache.js';
import { DEFAULT_TEAMS } from '../../src/data/default-teams.js';
import { toWorker } from '../../src/worker/protocol.js';

const USER = 0;
const payloadOf = (msg) => (msg?.payload?._jsonPayload ? JSON.parse(msg.payload._jsonPayload) : msg?.payload);
let leagueId;

// ADVANCE_FREE_AGENCY_DAY replies without a request id: the day is done when
// its "Free Agency Day N Complete" notification (or an ERROR) arrives.
let dayWaiter = null;
function advanceFreeAgencyDay() {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { dayWaiter = null; reject(new Error('Timeout waiting for a free agency day')); }, 180000);
    dayWaiter = (msg) => { clearTimeout(timer); dayWaiter = null; resolve(msg); };
    globalThis.self.onmessage({ data: { type: toWorker.ADVANCE_FREE_AGENCY_DAY, payload: {}, id: 'fa-term-day' } });
  });
}

const length = (id) => {
  const p = cache.getPlayer(id);
  return { teamId: p?.teamId, status: p?.status, years: p?.contract?.years, yearsRemaining: p?.contract?.yearsRemaining, yearsTotal: p?.contract?.yearsTotal, legacyYears: p?.years };
};

beforeAll(async () => {
  globalThis.__FOOTBALL_GM_LITE_BATCH_SIM__ = true;
  await loadWorkerModule();
  globalThis.__dynastySoakBroadcast = (msg) => {
    if (!dayWaiter) return;
    if (msg?.type === 'ERROR' || (msg?.type === 'NOTIFICATION' && /Free Agency Day \d+ Complete/.test(String(msg.payload?.message ?? '')))) dayWaiter(msg);
  };
  await dispatchWorker(toWorker.INIT);
  const boot = await dispatchWorker(toWorker.NEW_LEAGUE, { teams: DEFAULT_TEAMS, slotKey: 'save_slot_2', options: { year: 2026, rngSeed: 3131, userTeamId: USER, salaryCap: 500 } }, { timeoutMs: 180000 });
  leagueId = payloadOf(boot).activeLeagueId;
  await dispatchWorker(toWorker.LOAD_SAVE, { leagueId });
}, 240000);

describe('user free-agent signings keep their agreed term', () => {
  it('2y and 4y offers survive Start Season + reload and are not released as expiring next offseason', async () => {
    // Enter free agency the real way (re-signing window closes).
    cache.setMeta({ phase: 'offseason_resign' });
    await dispatchWorker(toWorker.ADVANCE_OFFSEASON, {}, { timeoutMs: 180000 });
    expect(cache.getMeta().phase).toBe('free_agency');
    // Two depth players the AI does not chase (so the user's overpay wins), who just left a 1-year deal: their legacy mirrors still
    // say 1. (Young, so the offseason retirement step cannot remove them.)
    const template = cache.getPlayersByTeam(USER)[0];
    for (const id of ['fa-2y', 'fa-4y']) {
      cache.setPlayer({
        ...JSON.parse(JSON.stringify(template)),
        id, name: `Term ${id}`, teamId: null, status: 'free_agent', offers: [], age: 25, ovr: 65, potential: 65,
        retirementYear: null, retired: false, personality: { traits: [] }, injuryWeeksRemaining: 0,
        contract: { baseAnnual: 2, signingBonus: 0, years: 0, yearsTotal: 1 },
      });
      Object.assign(cache.getPlayer(id), { years: 1, yearsTotal: 1 });
    }

    // Exactly what the Free Agency offer form submits.
    for (const [id, yearsTotal] of [['fa-2y', 2], ['fa-4y', 4]]) {
      await dispatchWorker(toWorker.SUBMIT_OFFER, { playerId: id, teamId: USER, contract: { baseAnnual: 20, yearsTotal, signingBonus: 0 } });
    }
    for (let day = 0; day < 10 && ['fa-2y', 'fa-4y'].some((id) => cache.getPlayer(id)?.teamId !== USER); day += 1) {
      const day = await advanceFreeAgencyDay();
      expect(day.type, JSON.stringify(payloadOf(day))).not.toBe('ERROR');
    }
    expect(length('fa-2y')).toMatchObject({ teamId: USER, years: 2, yearsRemaining: 2, yearsTotal: 2, legacyYears: 2 });
    expect(length('fa-4y')).toMatchObject({ teamId: USER, years: 4, yearsRemaining: 4, yearsTotal: 4, legacyYears: 4 });

    // Start Season (FA -> draft -> rollover) and a reload.
    const toPreseason = await dispatchWorker(toWorker.SIM_TO_PHASE, { targetPhase: 'preseason' }, { timeoutMs: 900000 });
    expect(toPreseason.type).toBe('FULL_STATE');
    expect(cache.getMeta().phase).toBe('preseason');
    await dispatchWorker(toWorker.SAVE_NOW);
    await dispatchWorker(toWorker.LOAD_SAVE, { leagueId });
    expect(length('fa-2y')).toMatchObject({ teamId: USER, years: 2, yearsRemaining: 2, yearsTotal: 2 });
    expect(length('fa-4y')).toMatchObject({ teamId: USER, years: 4, yearsRemaining: 4, yearsTotal: 4 });

    // The next re-signing window closes: one season ticks off, nobody expires.
    cache.setMeta({ phase: 'offseason_resign' });
    await dispatchWorker(toWorker.ADVANCE_OFFSEASON, {}, { timeoutMs: 180000 });
    expect(cache.getMeta().phase).toBe('free_agency');
    expect(length('fa-2y')).toMatchObject({ teamId: USER, status: 'active', years: 1, yearsRemaining: 1, yearsTotal: 2 });
    expect(length('fa-4y')).toMatchObject({ teamId: USER, status: 'active', years: 3, yearsRemaining: 3, yearsTotal: 4 });
  }, 1200000);
});
