import 'fake-indexeddb/auto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cache } from '../../src/db/cache.js';
import { toUI, toWorker } from '../../src/worker/protocol.js';
import { generateSlottedRookieContract } from '../../src/core/contracts/rookieWageScale.js';
import { ROOKIE_LOCKOUT_CODE } from '../../src/core/contracts/rookieContractRules.js';

const waiters = new Map();
let sequence = 0;
function send(type, payload = {}) {
  const id = `pr-i1-${++sequence}`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { waiters.delete(id); reject(new Error(`Timed out waiting for ${type}`)); }, 120_000);
    waiters.set(id, (message) => { clearTimeout(timer); resolve(message); });
    globalThis.self.onmessage({ data: { type, payload, id } });
  });
}

let evaluateExtensionTerms;

beforeAll(async () => {
  globalThis.self = {
    onmessage: null,
    postMessage(message) {
      if (waiters.has(message.id)) {
        const resolve = waiters.get(message.id);
        waiters.delete(message.id);
        resolve(message);
      }
    },
  };
  const worker = await import('../../src/worker/worker.js');
  evaluateExtensionTerms = worker.evaluateExtensionTerms;
  await send(toWorker.INIT);
  expect((await send(toWorker.USE_SAFE_STARTER_LEAGUE, {
    slotKey: 'save_slot_1',
    options: { rngSeed: 182901, userTeamId: 0, salaryCap: 301.2, name: 'PR I1 leaders' },
  })).type).toBe(toUI.FULL_STATE);
}, 180_000);

afterAll(() => { delete globalThis.self; });

describe('GET_LEAGUE_LEADERS team abbreviations', () => {
  it('returns BUF for teamId 0, the real abbreviation for another team, and FA for a free agent', async () => {
    const bufQb = cache.getPlayersByTeam(0).find((player) => player.pos === 'QB');
    const otherQb = cache.getPlayersByTeam(1).find((player) => player.pos === 'QB');
    const faQb = cache.getPlayersByTeam(2).find((player) => player.pos === 'QB');
    const otherAbbr = cache.getTeam(1).abbr;
    expect(bufQb.teamId).toBe(0);
    expect(otherAbbr).toBeTruthy();
    cache.updatePlayer(faQb.id, { teamId: null });
    cache.updateSeasonStat(bufQb.id, 0, { passYd: 400, passTD: 4, passAtt: 40, passComp: 25, gamesPlayed: 1 });
    cache.updateSeasonStat(otherQb.id, otherQb.teamId, { passYd: 250, passTD: 2, passAtt: 30, passComp: 18, gamesPlayed: 1 });
    cache.updateSeasonStat(faQb.id, null, { passYd: 80, passTD: 1, passAtt: 20, passComp: 10, gamesPlayed: 1 });

    const response = await send(toWorker.GET_LEAGUE_LEADERS, { mode: 'season' });
    expect(response.type).toBe(toUI.LEAGUE_LEADERS);
    const rows = response.payload.categories.passing.passYards;
    const byId = new Map(rows.map((row) => [String(row.playerId), row]));
    expect(byId.get(String(bufQb.id))).toMatchObject({ teamId: 0, teamAbbr: 'BUF', value: 400 });
    expect(byId.get(String(otherQb.id))).toMatchObject({ teamAbbr: otherAbbr, value: 250 });
    expect(byId.get(String(faQb.id)).teamId == null).toBe(true);
    expect(byId.get(String(faQb.id)).teamAbbr).toBe('FA');
  });
});

describe('evaluateExtensionTerms rookie lockout', () => {
  it('still declines a slotted year-0 rookie with ROOKIE_LOCKOUT', () => {
    const player = {
      id: 'locked-rookie',
      name: 'Locked Rookie',
      pos: 'WR',
      age: 22,
      ovr: 90,
      teamId: 1,
      contract: generateSlottedRookieContract(1),
    };
    const result = evaluateExtensionTerms({
      player,
      team: { id: 1, wins: 4, losses: 2 },
      resolvedTeamId: 1,
      contract: { baseAnnual: 30, years: 4, yearsTotal: 4, guaranteedPct: 0.6 },
      meta: { phase: 'regular', difficulty: 'Normal', currentSeasonId: 's1' },
    });
    expect(result).toMatchObject({ status: 'declined', code: ROOKIE_LOCKOUT_CODE });
    expect(result.reason).toMatch(/third regular season/);
  });
});
