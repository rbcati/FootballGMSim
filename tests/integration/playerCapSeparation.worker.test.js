/**
 * PR A — player salary cap vs staff operating expenses, through the real worker.
 *
 *  - Every team's stored capUsed / capRoom / cap floor status is player cap hits
 *    + dead money, reconciled independently; staff payroll is stored deduplicated
 *    and charged only to operating expenses (financials).
 *  - A huge staff bill changes no player-cap number and does not block a free
 *    agent signing that fits the player cap.
 *  - team.projectedCapRoomNextYear is the stored Year +1 projection and is
 *    refreshed by roster/contract mutations.
 *  - Save/load recalculates a legacy save (aliased staff, staff-inflated capUsed,
 *    no projection) to the new model, and a current save reloads unchanged.
 *  - The shared legality gate and capUsed agree; no team is over the cap.
 */
import 'fake-indexeddb/auto';
import { beforeAll, describe, expect, it } from 'vitest';
import { loadWorkerModule, dispatchWorker } from '../../src/testSupport/dynastySoakRunner.js';
import { cache } from '../../src/db/cache.js';
import { DEFAULT_TEAMS } from '../../src/data/default-teams.js';
import { toWorker, toUI } from '../../src/worker/protocol.js';
import { calculateContractCapHit, normalizeContractDetails } from '../../src/core/contracts/realisticContracts.js';
import { getContractSchedule } from '../../src/core/contracts/contractYears.js';
import { projectTeamPlayerCap } from '../../src/core/contracts/playerCapProjection.js';
import { CORE_STAFF_ROLES } from '../../src/core/staff/staffFoundation.js';
import { validateLeagueTeamLegality } from '../../src/core/teamValidation.js';

const payloadOf = (msg) => (msg?.payload?._jsonPayload ? JSON.parse(msg.payload._jsonPayload) : msg?.payload);
const TIMEOUT_MS = 240000;
let leagueId;
let USER;

/** Player cap used, computed independently of the worker: cents for veterans, dollars for rookies. */
function independentPlayerCap(teamId) {
  const team = cache.getTeam(teamId);
  let cents = 0;
  let dollars = 0;
  for (const p of cache.getPlayersByTeam(teamId)) {
    const contract = normalizeContractDetails(p.contract ?? {}, p);
    const hit = calculateContractCapHit(contract, { includeLikelyIncentives: true });
    if (getContractSchedule(contract).status === 'scheduled') dollars += Math.round(hit * 1e6);
    else cents += Math.round(hit * 100);
  }
  const deadCents = Math.round(Math.max(0, Number(team.deadCap ?? 0)) * 100);
  return {
    capUsed: ((cents + deadCents) * 10_000 + dollars) / 1e6,
    capRoom: ((Math.round(Number(team.capTotal) * 100) - cents - deadCents) * 10_000 - dollars) / 1e6,
  };
}
function independentStaff(team) {
  return Math.round(Object.keys(CORE_STAFF_ROLES).reduce((s, k) => s + Number(team.staff?.[k]?.contract?.annualSalary ?? team.staff?.[k]?.annualSalary ?? 0), 0) * 100) / 100;
}

beforeAll(async () => {
  await loadWorkerModule();
  await dispatchWorker(toWorker.INIT);
  const boot = await dispatchWorker(toWorker.NEW_LEAGUE, { teams: DEFAULT_TEAMS, slotKey: 'save_slot_7', options: { year: 2026, rngSeed: 7171, userTeamId: 0, salaryCap: 301.2 } }, { timeoutMs: 180000 });
  leagueId = payloadOf(boot).activeLeagueId;
  await dispatchWorker(toWorker.LOAD_SAVE, { leagueId });
  USER = Number(cache.getMeta().userTeamId);
}, TIMEOUT_MS);

describe('player salary cap excludes staff payroll (worker)', () => {
  it('every team reconciles: capUsed = player hits + dead money; staff deduplicated, in operating expenses only', () => {
    const teams = cache.getAllTeams();
    expect(teams).toHaveLength(32);
    for (const team of teams) {
      const expected = independentPlayerCap(team.id);
      expect(Math.abs(team.capUsed - expected.capUsed), `${team.abbr} capUsed`).toBeLessThan(1e-9);
      expect(Math.abs(team.capRoom - expected.capRoom), `${team.abbr} capRoom`).toBeLessThan(1e-9);
      expect(team.staffPayroll, `${team.abbr} staff`).toBe(independentStaff(team));
      expect(team.capStatus).toBe(team.capUsed > team.capTotal ? 'over' : team.capUsed < team.capFloor ? 'below_floor' : 'healthy');
      expect(team.playerCapProjection[0].capUsed).toBe(team.capUsed);
      expect(team.projectedCapRoomNextYear).toBe(team.playerCapProjection[1].capRoom);
      expect(team.financials.staffPayroll).toBe(team.staffPayroll);
    }
    const players = cache.getAllPlayers().filter((p) => p.teamId != null && p.status !== 'retired' && p.status !== 'free_agent');
    const { issues } = validateLeagueTeamLegality({ teams, players, phase: cache.getMeta().phase });
    expect(issues.filter((i) => i.code === 'cap_limit')).toEqual([]);
  });

  it('a $400M staff bill changes no player-cap number and does not block a free-agent signing', async () => {
    const team = cache.getTeam(USER);
    const before = { capUsed: team.capUsed, capRoom: team.capRoom, capStatus: team.capStatus, proj: team.projectedCapRoomNextYear, cash: team.financials.netCashFlow };
    const scout = { ...team.staff.scoutDirector, contract: { ...team.staff.scoutDirector.contract, annualSalary: 400 }, annualSalary: 400 };
    cache.updateTeam(USER, { staff: { ...team.staff, scoutDirector: scout, leadScout: scout, proScout: scout } });

    // Make roster room, then sign a free agent whose hit fits the player cap.
    const roster = cache.getPlayersByTeam(USER).slice().sort((a, b) => Number(a.ovr ?? 0) - Number(b.ovr ?? 0));
    const cut = roster.find((p) => Number(p.contract?.signingBonus ?? 0) === 0) ?? roster[0];
    const released = await dispatchWorker(toWorker.RELEASE_PLAYER, { playerId: cut.id, teamId: USER });
    expect(released.type, JSON.stringify(payloadOf(released))).not.toBe(toUI.ERROR);
    const afterRelease = cache.getTeam(USER);
    expect(afterRelease.staffPayroll).toBe(independentStaff(afterRelease));
    expect(afterRelease.staffPayroll).toBeGreaterThanOrEqual(400);
    const expected = independentPlayerCap(USER);
    expect(Math.abs(afterRelease.capUsed - expected.capUsed)).toBeLessThan(1e-9);
    expect(Math.abs(afterRelease.capRoom - expected.capRoom)).toBeLessThan(1e-9);
    expect(afterRelease.capRoom).toBeGreaterThan(0); // the old model would be ~$400M over
    expect(afterRelease.financials.netCashFlow).toBeLessThan(before.cash - 390);

    const fa = cache.getAllPlayers().find((p) => (p.teamId == null || p.status === 'free_agent') && p.status !== 'retired' && p.status !== 'draft_eligible');
    expect(fa).toBeTruthy();
    const signed = await dispatchWorker(toWorker.SIGN_PLAYER, {
      playerId: fa.id, teamId: USER,
      contract: { baseAnnual: 1.5, signingBonus: 0, years: 2, yearsRemaining: 2, yearsTotal: 2, guaranteedPct: 0 },
    });
    expect(signed.type, JSON.stringify(payloadOf(signed))).not.toBe(toUI.ERROR);
    expect(Number(cache.getPlayer(fa.id)?.teamId)).toBe(USER);
    const afterSign = cache.getTeam(USER);
    const expectedAfterSign = independentPlayerCap(USER);
    expect(Math.abs(afterSign.capUsed - expectedAfterSign.capUsed)).toBeLessThan(1e-9);
  }, TIMEOUT_MS);

  it('projectedCapRoomNextYear is the Year +1 projection and refreshes after a roster mutation', async () => {
    const team = cache.getTeam(USER);
    const recompute = () => {
      const t = cache.getTeam(USER);
      return projectTeamPlayerCap({
        roster: cache.getPlayersByTeam(USER), capLimit: t.capTotal, deadCap: t.deadCap,
        deadMoneyNextYear: t.deadMoneyNextYear, economy: cache.getMeta().economy, season: cache.getMeta().year,
      });
    };
    expect(team.playerCapProjection).toEqual(recompute());
    expect(team.projectedCapRoomNextYear).not.toBe(team.capRoom); // expiring deals / cap growth differ
    // Release a multi-year veteran: this year's and next year's numbers both move.
    const vet = cache.getPlayersByTeam(USER)
      .filter((p) => Number(p.contract?.years ?? 0) >= 2 && getContractSchedule(p.contract).status !== 'scheduled')
      .sort((a, b) => Number(b.contract?.baseAnnual ?? 0) - Number(a.contract?.baseAnnual ?? 0))[0];
    const beforeNext = team.projectedCapRoomNextYear;
    const msg = await dispatchWorker(toWorker.RELEASE_PLAYER, { playerId: vet.id, teamId: USER });
    expect(msg.type, JSON.stringify(payloadOf(msg))).not.toBe(toUI.ERROR);
    const after = cache.getTeam(USER);
    expect(after.playerCapProjection).toEqual(recompute());
    expect(after.projectedCapRoomNextYear).toBe(after.playerCapProjection[1].capRoom);
    expect(after.projectedCapRoomNextYear).not.toBe(beforeNext);
    // Staff payroll never enters next year's room.
    const p1 = after.playerCapProjection[1];
    expect(p1.capRoom).toBe(Math.round((p1.salaryCap - p1.capUsed) * 1e6) / 1e6);
  }, TIMEOUT_MS);

  it('save/load recalculates a legacy save to the player-cap model; a current save reloads unchanged', async () => {
    const aiTeam = cache.getAllTeams().find((t) => Number(t.id) !== USER);
    const expectedCap = independentPlayerCap(aiTeam.id);
    // Legacy shape: legacy staff keys + aliases, staff-inflated capUsed, no projection.
    const legacyStaff = { ...aiTeam.staff };
    const legacyScout = { ...legacyStaff.scoutDirector };
    legacyStaff.scout = legacyScout;
    legacyStaff.leadScout = legacyScout;
    legacyStaff.proScout = legacyScout;
    delete legacyStaff.scoutDirector;
    const aliasCount = Object.keys(legacyStaff).reduce((s, k) => s + (legacyStaff[k]?.roleKey ? Number(legacyStaff[k]?.contract?.annualSalary ?? legacyStaff[k]?.annualSalary ?? 0) : 0), 0);
    cache.updateTeam(aiTeam.id, {
      staff: legacyStaff,
      staffPayroll: aliasCount,
      capUsed: expectedCap.capUsed + aliasCount,
      capRoom: expectedCap.capRoom - aliasCount,
      playerCapProjection: undefined,
      projectedCapRoomNextYear: undefined,
    });
    expect((await dispatchWorker(toWorker.SAVE_NOW)).type).not.toBe(toUI.ERROR);
    const loaded = await dispatchWorker(toWorker.LOAD_SAVE, { leagueId });
    expect(loaded.type, JSON.stringify(payloadOf(loaded))).not.toBe(toUI.ERROR);

    const migrated = cache.getTeam(aiTeam.id);
    expect(Math.abs(migrated.capUsed - expectedCap.capUsed)).toBeLessThan(1e-9);
    expect(Math.abs(migrated.capRoom - expectedCap.capRoom)).toBeLessThan(1e-9);
    expect(migrated.staffPayroll).toBe(independentStaff(migrated));
    expect(migrated.staffPayroll).toBeLessThan(aliasCount);
    expect(migrated.projectedCapRoomNextYear).toBe(migrated.playerCapProjection[1].capRoom);

    const snapshot = cache.getAllTeams().map((t) => [t.id, t.capUsed, t.capRoom, t.staffPayroll, t.projectedCapRoomNextYear, t.capStatus]);
    expect((await dispatchWorker(toWorker.SAVE_NOW)).type).not.toBe(toUI.ERROR);
    expect((await dispatchWorker(toWorker.LOAD_SAVE, { leagueId })).type).not.toBe(toUI.ERROR);
    expect(cache.getAllTeams().map((t) => [t.id, t.capUsed, t.capRoom, t.staffPayroll, t.projectedCapRoomNextYear, t.capStatus])).toEqual(snapshot);
  }, TIMEOUT_MS);

  it('GET_ROSTER serves the same player-cap numbers the team record holds', async () => {
    const msg = await dispatchWorker(toWorker.GET_ROSTER, { teamId: USER });
    const payload = payloadOf(msg);
    const team = cache.getTeam(USER);
    expect(payload.team.capUsed).toBe(team.capUsed);
    expect(payload.playerCap.projection[0].capUsed).toBe(team.capUsed);
    expect(payload.playerCap.projectedCapRoomNextYear).toBe(team.projectedCapRoomNextYear);
    expect(payload.playerCap.staffPayroll).toBe(team.staffPayroll);
    const hits = Object.values(payload.playerCap.capHitByPlayerId);
    expect(hits).toHaveLength(cache.getPlayersByTeam(USER).length);
    expect(Math.abs(hits.reduce((s, v) => s + v, 0) - team.playerPayroll)).toBeLessThan(0.005);
  }, TIMEOUT_MS);
});
