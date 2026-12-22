/**
 * PR 4 — rookie scale, end to end through the real worker.
 *
 *  1. A full 32-team draft: every signed rookie's cap hit equals the
 *     projectRookieSlotCost projection the pre-draft reserve used, stored
 *     capUsed / capRoom move by exactly the reserved amounts (whole dollars),
 *     and Pick #1 carries the calibrated $10,412,836 Year-1 hit.
 *  2. Undrafted prospects become free agents with udfaStatus 'unsigned'; the
 *     first signing commits the 3-year UDFA contract and flips the status to
 *     'signed' (persisted); a later re-signing is a veteran contract.
 *  3. ROOKIE_LOCKOUT rejects GET_EXTENSION_QUOTE, EXTEND_CONTRACT and
 *     RESTRUCTURE_CONTRACT for a locked rookie, and unlocks in the third
 *     season's re-signing window.
 *  4. Rollover + save/reload matrix: Y1 hit, Y2–Y4 projections, then
 *     Y1→Y2, Y2→Y3, Y3→Y4 expiries with a reload after each. Stored team cap
 *     (user and AI) is exact right after expiry, before any free-agent offer.
 *  5. PR D: OFFER_EXTENSION_TO_WITHDRAW honours the lockout, GET_EXTENSION_ASK
 *     carries it, APPLY_FRANCHISE_TAG requires years === 1, management intent
 *     cannot record a recommitment, view-state rookieLockout comes from the
 *     raw contract, and traded / legacy / legacy-'offseason' cases reload.
 */
import 'fake-indexeddb/auto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// The rollover matrix follows two specific drafted rookies through three
// offseasons. A random retirement roll (e.g. sudden_motivation) would remove
// one of them and end the contract checks early, so only those two ids are
// dropped from the retirement result. evaluateRetirements still runs for the
// whole league with the same random draws; every other player retires as usual.
const retirementExemptIds = vi.hoisted(() => new Set());
vi.mock('../../src/core/retirement-system.js', async () => {
  const actual = await vi.importActual('../../src/core/retirement-system.js');
  return {
    ...actual,
    evaluateRetirements: (...args) => {
      const result = actual.evaluateRetirements(...args);
      return { ...result, retirements: result.retirements.filter((r) => !retirementExemptIds.has(String(r.id))) };
    },
  };
});
import { loadWorkerModule, dispatchWorker } from '../../src/testSupport/dynastySoakRunner.js';
import { cache } from '../../src/db/cache.js';
import { DEFAULT_TEAMS } from '../../src/data/default-teams.js';
import { toWorker, toUI } from '../../src/worker/protocol.js';
import {
  computeRookieCapReserve,
  getRookieScaleConfig,
  projectRookieSlotCost,
} from '../../src/core/contracts/rookieScaleConfig.js';
import { buildUdfaContract, getRookieLockoutDetail } from '../../src/core/contracts/rookieContractRules.js';
import { generateSlottedRookieContract } from '../../src/core/contracts/rookieWageScale.js';
import { planContractExpiry } from '../../src/core/contracts/contractExpiry.js';
import { getRestructureSummaryForUI } from '../../src/core/contracts/restructureEngine.js';
import {
  calculateContractCapHit,
  calculateTeamPayroll,
  normalizeContractDetails,
} from '../../src/core/contracts/realisticContracts.js';

const payloadOf = (msg) => (msg?.payload?._jsonPayload ? JSON.parse(msg.payload._jsonPayload) : msg?.payload);
const TERMINAL = new Set([toUI.DRAFT_STATE, toUI.FULL_STATE, toUI.ERROR, toUI.STATE_UPDATE, toUI.EXTENSION_ASK]);
const dollars = (m) => Math.round(Number(m) * 1e6);
const isWholeDollar = (m) => Math.abs(Number(m) * 1e6 - Math.round(Number(m) * 1e6)) < 1e-3;

// Draft messages answer with DRAFT_STATE (or FULL_STATE after the final pick
// rolls the season over); route replies by request id.
const pending = new Map();
let seq = 0;
function send(type, payload = {}) {
  const id = `rookie-pr4-${++seq}`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`Timeout waiting for ${type}`)); }, 300000);
    pending.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
    globalThis.self.onmessage({ data: { type, payload, id } });
  });
}

let leagueId;
let USER;
let draftConfig;
const state = { userRookieId: null, aiRookieId: null, aiTeamId: null, userRookiePick: null, aiRookiePick: null };

beforeAll(async () => {
  await loadWorkerModule();
  globalThis.__dynastySoakBroadcast = (msg) => {
    if (msg?.id && pending.has(msg.id) && TERMINAL.has(msg.type)) {
      const done = pending.get(msg.id);
      pending.delete(msg.id);
      done(msg);
    }
  };
  await dispatchWorker(toWorker.INIT);
  // The 2025 season has been played: its draft signs 2026 League Year rookies
  // under the $301.2M calibration cap.
  const boot = await dispatchWorker(toWorker.NEW_LEAGUE, { teams: DEFAULT_TEAMS, slotKey: 'save_slot_4', options: { year: 2025, rngSeed: 4242, userTeamId: 0, salaryCap: 301.2 } }, { timeoutMs: 180000 });
  leagueId = payloadOf(boot).activeLeagueId;
  await dispatchWorker(toWorker.LOAD_SAVE, { leagueId });
}, 240000);

afterAll(() => { delete globalThis.__dynastySoakBroadcast; });

/** Stored cap fields recomputed from scratch with the worker's own formula inputs. */
function recomputedCap(teamId) {
  const team = cache.getTeam(teamId);
  const roster = cache.getPlayersByTeam(teamId).map((p) => ({ ...p, contract: normalizeContractDetails(p?.contract ?? {}, p) }));
  return calculateTeamPayroll({
    roster,
    staffPayroll: Number(team.staffPayroll ?? 0),
    deadCap: Number(team.deadCap ?? 0),
    capFloor: Number(team.capFloor ?? 0),
    capLimit: Number(team.capTotal),
  });
}

function expectStoredCapExact(teamId, label) {
  const team = cache.getTeam(teamId);
  const fresh = recomputedCap(teamId);
  expect(team.capUsed, `${label}: team ${teamId} capUsed`).toBe(fresh.totalPayroll);
  expect(team.capRoom, `${label}: team ${teamId} capRoom`).toBe(fresh.capSpace);
  expect(isWholeDollar(team.capUsed), `${label}: capUsed whole dollars`).toBe(true);
  expect(isWholeDollar(team.capRoom), `${label}: capRoom whole dollars`).toBe(true);
}

const projectionFor = (pk) => projectRookieSlotCost({ overallPick: pk.overall, round: pk.round, isCompensatory: !!pk.isCompensatory, config: draftConfig });
const capHitNow = (id) => calculateContractCapHit(normalizeContractDetails(cache.getPlayer(id).contract, cache.getPlayer(id)));
const capHitAt = (id, yearOffset) => calculateContractCapHit(normalizeContractDetails(cache.getPlayer(id).contract, cache.getPlayer(id)), { yearOffset });

describe.sequential('PR 4 rookie scale through the worker', () => {
  it('32-team draft: signed rookies reconcile with the reserve, capUsed and capRoom to the dollar; Pick #1 = $10,412,836', async () => {
    cache.setMeta({ phase: 'draft', draftState: null, currentWeek: 1 });
    const meta0 = cache.getMeta();
    expect(meta0.year).toBe(2025);
    expect(meta0.economy.currentSalaryCap).toBe(301.2);
    draftConfig = getRookieScaleConfig({ draftLeagueYear: 2026, economy: meta0.economy });
    expect(draftConfig.capIndex).toBe(1);

    const started = await send(toWorker.START_DRAFT);
    expect(started.type).toBe(toUI.DRAFT_STATE);
    const picks0 = cache.getMeta().draftState.picks;
    // The user owns the final slot, so the draft halts there and every other
    // pick is made before the automatic season rollover.
    USER = Number(picks0[picks0.length - 1].teamId);
    cache.setMeta({ userTeamId: USER });

    const teams = cache.getAllTeams().map((t) => Number(t.id));
    expect(teams).toHaveLength(32);
    const before = new Map(teams.map((id) => [id, { capUsed: cache.getTeam(id).capUsed, capRoom: cache.getTeam(id).capRoom }]));
    const reserveBefore = new Map(teams.map((id) => [id, computeRookieCapReserve({ teamId: id, picks: picks0, draftSeason: 2025, config: draftConfig })]));
    for (const r of reserveBefore.values()) {
      expect(r.accountingModel).toBe('full_roster');
      expect(r).not.toHaveProperty('unsignedHolds');
    }
    // The draft room's user reserve is the same computation.
    const view = payloadOf(await send(toWorker.GET_DRAFT_STATE));
    expect(view.userRookieCapReserve.reserveCurrentYear).toBe(reserveBefore.get(USER).reserveCurrentYear);
    // Pending commitment only: the reserve is not in capUsed.
    for (const id of teams) expectStoredCapExact(id, 'pre-draft');

    // Draft everything up to the final slot.
    for (let guard = 0; guard < 800; guard += 1) {
      const ds = cache.getMeta().draftState;
      if (ds.currentPickIndex >= ds.picks.length - 1) break;
      const pk = ds.picks[ds.currentPickIndex];
      let reply;
      if (cache.getMeta().pendingDraftTradeProposal) {
        reply = await send(toWorker.REJECT_DRAFT_TRADE, {});
      } else if (Number(pk.teamId) === USER) {
        const best = cache.getAllPlayers().filter((p) => p.status === 'draft_eligible').sort((a, b) => (b.ovr ?? 0) - (a.ovr ?? 0))[0];
        reply = await send(toWorker.MAKE_DRAFT_PICK, { playerId: best.id });
      } else {
        reply = await send(toWorker.SIM_DRAFT_PICK, {});
      }
      expect(reply.type, JSON.stringify(payloadOf(reply))).not.toBe(toUI.ERROR);
    }
    const ds = cache.getMeta().draftState;
    expect(ds.currentPickIndex).toBe(ds.picks.length - 1);
    expect(cache.getMeta().phase).toBe('draft');

    // Every signed contract is the projection its slot reserved.
    const made = ds.picks.filter((pk) => pk.playerId != null);
    expect(made.length).toBe(ds.picks.length - 1);
    const signedByTeam = new Map(teams.map((id) => [id, 0]));
    for (const pk of made) {
      const proj = projectionFor(pk);
      const player = cache.getPlayer(pk.playerId);
      expect(player.contract).toMatchObject({ rookieContractType: 'drafted', bonusProrationYears: 4, years: 4, yearsTotal: 4 });
      expect(capHitNow(pk.playerId), `pick #${pk.overall}`).toBe(proj.capHitCurrentYear);
      signedByTeam.set(Number(pk.teamId), signedByTeam.get(Number(pk.teamId)) + proj.dollars.capHitCurrentYear);
    }
    // Stored capUsed rose by exactly the signed rookies' hits; capRoom fell by the same.
    for (const id of teams) {
      const t = cache.getTeam(id);
      expect(dollars(t.capUsed) - dollars(before.get(id).capUsed), `team ${id} capUsed delta`).toBe(signedByTeam.get(id));
      expect(dollars(before.get(id).capRoom) - dollars(t.capRoom), `team ${id} capRoom delta`).toBe(signedByTeam.get(id));
      expectStoredCapExact(id, 'post-draft');
    }
    // League-wide, the pre-draft reserve equals what was signed plus the slot still to come.
    const lastProj = projectionFor(ds.picks[ds.picks.length - 1]);
    const reservedTotal = [...reserveBefore.values()].reduce((t, r) => t + dollars(r.reserveCurrentYear), 0);
    const signedTotal = [...signedByTeam.values()].reduce((t, v) => t + v, 0);
    expect(signedTotal + lastProj.dollars.capHitCurrentYear).toBe(reservedTotal);
    // The user's remaining reserve is exactly the final slot.
    expect(payloadOf(await send(toWorker.GET_DRAFT_STATE)).userRookieCapReserve.reserveCurrentYear).toBe(lastProj.capHitCurrentYear);

    // Pick #1 carries the calibrated anchor.
    const first = ds.picks.find((pk) => pk.overall === 1);
    expect(capHitNow(first.playerId)).toBe(10.412836);
    expect(cache.getPlayer(first.playerId).contract).toMatchObject({ baseAnnual: 0.885, signingBonus: 38.111344, nonProratedSalaryByYear: [0.885, 3.488209, 6.091418, 8.694627] });

    // Rookies tracked by the rollover matrix: the user's first R1 pick and
    // the earliest AI-owned R1 pick.
    const userPick = made.find((pk) => Number(pk.teamId) === USER && pk.round === 1);
    const aiPick = made.find((pk) => Number(pk.teamId) !== USER && pk.round === 1);
    Object.assign(state, {
      userRookieId: userPick.playerId, userRookiePick: userPick,
      aiRookieId: aiPick.playerId, aiRookiePick: aiPick, aiTeamId: Number(aiPick.teamId),
    });
    retirementExemptIds.add(String(userPick.playerId));
    retirementExemptIds.add(String(aiPick.playerId));

    // The final pick rolls the season over (UDFAs released, cap rolled).
    const best = cache.getAllPlayers().filter((p) => p.status === 'draft_eligible').sort((a, b) => (b.ovr ?? 0) - (a.ovr ?? 0))[0];
    const last = await send(toWorker.MAKE_DRAFT_PICK, { playerId: best.id });
    expect(last.type, JSON.stringify(payloadOf(last))).not.toBe(toUI.ERROR);
    expect(cache.getMeta().phase).toBe('preseason');
    const lastPk = cache.getMeta().draftState?.picks?.[ds.picks.length - 1] ?? { ...ds.picks[ds.picks.length - 1], playerId: best.id };
    expect(capHitNow(lastPk.playerId ?? best.id)).toBe(lastProj.capHitCurrentYear);
    // Contracts are fixed at signing: the post-draft cap rollover changes no rookie hit.
    expect(capHitNow(first.playerId)).toBe(10.412836);
    for (const id of teams) expectStoredCapExact(id, 'post-rollover');
  }, 900000);

  it('UDFAs: released unsigned; first signing commits the 3-year UDFA deal and flips to signed (persisted); re-signing is veteran', async () => {
    const udfas = cache.getAllPlayers().filter((p) => p.undraftedFreeAgent === true);
    expect(udfas.length).toBeGreaterThan(0);
    for (const p of udfas) {
      if (p.status === 'free_agent') expect(p.udfaStatus, `free UDFA ${p.id}`).toBe('unsigned');
      else {
        // Signed during the rollover's roster fill: always the UDFA contract.
        expect(p.udfaStatus).toBe('signed');
        expect(p.contract.rookieContractType).toBe('undrafted');
      }
    }
    const target = udfas.filter((p) => p.status === 'free_agent').sort((a, b) => (b.ovr ?? 0) - (a.ovr ?? 0))[0];
    expect(target).toBeTruthy();

    // Make room on the user's roster if needed.
    const limitRelease = cache.getPlayersByTeam(USER).sort((a, b) => (a.ovr ?? 0) - (b.ovr ?? 0))
      .find((p) => p.contract?.rookieContractType == null);
    await dispatchWorker(toWorker.RELEASE_PLAYER, { playerId: limitRelease.id, teamId: USER });

    const meta = cache.getMeta();
    expect(meta.phase).toBe('preseason');
    const expected = buildUdfaContract({ startLeagueYear: Number(meta.year), signingBonus: 1.0, economy: meta.economy });
    const signed = await dispatchWorker(toWorker.SIGN_PLAYER, { playerId: target.id, teamId: USER, contract: { baseAnnual: 2.5, signingBonus: 1.0, yearsTotal: 1, years: 1 } });
    expect(signed.type, JSON.stringify(payloadOf(signed))).not.toBe(toUI.ERROR);
    const check = () => {
      const p = cache.getPlayer(target.id);
      expect(p.udfaStatus).toBe('signed');
      expect(p.contract).toMatchObject({
        years: 3, yearsTotal: 3, rookieContractType: 'undrafted', bonusProrationYears: 3,
        baseAnnual: expected.baseAnnual, signingBonus: expected.signingBonus,
        nonProratedSalaryByYear: expected.nonProratedSalaryByYear,
      });
      expect(dollars(expected.signingBonus) % 3).toBe(0);
      expectStoredCapExact(USER, 'udfa signing');
    };
    check();
    await dispatchWorker(toWorker.SAVE_NOW);
    await dispatchWorker(toWorker.LOAD_SAVE, { leagueId });
    check();

    // Released and re-signed: a signed UDFA gets veteran treatment.
    await dispatchWorker(toWorker.RELEASE_PLAYER, { playerId: target.id, teamId: USER });
    expect(cache.getPlayer(target.id).status).toBe('free_agent');
    const again = await dispatchWorker(toWorker.SIGN_PLAYER, { playerId: target.id, teamId: USER, contract: { baseAnnual: 1.2, signingBonus: 0, yearsTotal: 1, years: 1 } });
    expect(again.type, JSON.stringify(payloadOf(again))).not.toBe(toUI.ERROR);
    const vet = cache.getPlayer(target.id);
    expect(vet.udfaStatus).toBe('signed');
    expect(vet.contract).toMatchObject({ years: 1, baseAnnual: 1.2 });
    expect(vet.contract.rookieContractType ?? null).toBeNull();
    expect(vet.contract.nonProratedSalaryByYear).toBeUndefined();
  }, 600000);

  it('ROOKIE_LOCKOUT: quote, extension commit and restructure are rejected for a Year-1 rookie', async () => {
    const id = state.userRookieId;
    const before = JSON.stringify(cache.getPlayer(id).contract);
    expect(cache.getMeta().phase).toBe('preseason');

    const quote = payloadOf(await dispatchWorker(toWorker.GET_EXTENSION_QUOTE, { playerId: id, teamId: USER }));
    expect(quote).toMatchObject({ canCommit: false, blockCode: 'ROOKIE_LOCKOUT' });

    const extend = await dispatchWorker(toWorker.EXTEND_CONTRACT, { playerId: id, teamId: USER, contract: { years: 5, yearsTotal: 5, baseAnnual: 40, signingBonus: 20, guaranteedPct: 0.9 } });
    expect(extend.type).toBe(toUI.EXTENSION_RESPONSE);
    expect(payloadOf(extend)).toMatchObject({ status: 'declined', rejectionCode: 'ROOKIE_LOCKOUT' });

    // These two replies are routed by request id (STATE_UPDATE / ERROR).
    const restructure = await send(toWorker.RESTRUCTURE_CONTRACT, { playerId: id, teamId: USER });
    expect(restructure.type).toBe(toUI.ERROR);
    expect(payloadOf(restructure)).toMatchObject({ code: 'ROOKIE_LOCKOUT' });
    expect(payloadOf(restructure).message).toMatch(/rookie contract/);

    // The roster UI's restructure eligibility (RosterManager) for the same player and phase.
    const ui = getRestructureSummaryForUI(cache.getPlayer(id), cache.getTeam(USER), cache.getMeta().year, { phase: cache.getMeta().phase });
    expect(ui).toMatchObject({ eligible: false, code: 'ROOKIE_LOCKOUT' });

    expect(JSON.stringify(cache.getPlayer(id).contract)).toBe(before);
  }, 240000);

  it('rollover + save/reload matrix: Y1→Y2→Y3→Y4 for user and AI rookies; stored cap exact right after each expiry', async () => {
    const ids = [state.userRookieId, state.aiRookieId];
    const projections = new Map([
      [state.userRookieId, projectionFor(state.userRookiePick)],
      [state.aiRookieId, projectionFor(state.aiRookiePick)],
    ]);
    // Y1 hit and Y2–Y4 projections.
    for (const id of ids) {
      const proj = projections.get(id);
      expect(capHitNow(id)).toBe(proj.capHitByYear[0]);
      for (let y = 1; y < 4; y += 1) expect(capHitAt(id, y), `player ${id} Y${y + 1} projection`).toBe(proj.capHitByYear[y]);
      expect(capHitAt(id, 4)).toBeNull();
    }

    for (let year = 1; year <= 3; year += 1) {
      // Isolate the rookie step: the user's expiring veterans are re-committed,
      // so no release touches the user team and only its rookies' move to next
      // year's scheduled pay can trigger the recalculation. Verified: with the
      // decrement-only touchedTeams fix disabled, the exact-cap check below
      // fails (stored capUsed stays stale until the next recalculation).
      for (const p of cache.getPlayersByTeam(USER)) {
        if (p.contract?.rookieContractType == null && Number(p.contract?.years) <= 1) cache.updatePlayer(p.id, { extensionDecision: 'extended' });
      }
      cache.setMeta({ phase: 'offseason_resign' });
      const advanced = await dispatchWorker(toWorker.ADVANCE_OFFSEASON, {}, { timeoutMs: 180000 });
      expect(advanced.type, JSON.stringify(payloadOf(advanced))).not.toBe(toUI.ERROR);
      expect(cache.getMeta().phase).toBe('free_agency');

      const verify = (label) => {
        for (const id of ids) {
          const proj = projections.get(id);
          const p = cache.getPlayer(id);
          expect(p, `${label}: player ${id} still rostered`).toBeTruthy();
          expect(p.contract.years, label).toBe(4 - year);
          expect(p.contract.baseAnnual, label).toBe(proj.nonProratedSalaryByYear[year]);
          expect(capHitNow(id), `${label}: player ${id} Y${year + 1} hit`).toBe(proj.capHitByYear[year]);
          for (let y = year + 1; y < 4; y += 1) expect(capHitAt(id, y - year)).toBe(proj.capHitByYear[y]);
        }
        // Stored cap is already right — before any free-agent offer is made.
        expectStoredCapExact(USER, `${label} user`);
        expectStoredCapExact(state.aiTeamId, `${label} AI`);
      };
      verify(`Y${year}→Y${year + 1} after expiry`);
      await dispatchWorker(toWorker.SAVE_NOW);
      await dispatchWorker(toWorker.LOAD_SAVE, { leagueId });
      verify(`Y${year}→Y${year + 1} after reload`);

      if (year === 2) {
        // Third season (index 2): still locked in free agency, unlocked in the
        // re-signing window once its regular season is over.
        const locked = payloadOf(await dispatchWorker(toWorker.GET_EXTENSION_QUOTE, { playerId: state.userRookieId, teamId: USER }));
        expect(locked.blockCode).toBe('ROOKIE_LOCKOUT');
        cache.setMeta({ phase: 'offseason_resign' });
        const open = payloadOf(await dispatchWorker(toWorker.GET_EXTENSION_QUOTE, { playerId: state.userRookieId, teamId: USER }));
        expect(open.blockCode ?? null).not.toBe('ROOKIE_LOCKOUT');
      }
    }
  }, 900000);
});

// ── PR D: lockout enforcement on the remaining worker paths ─────────────────
// Replies that can be ERROR go through send() (routed by request id;
// dispatchWorker rejects on ERROR). Runs after the rollover matrix: the user's real drafted rookie is now in
// Year 4 (years 1). Other cases use synthetic rookie-scale contracts placed on
// user-team players, so every lockout year and phase can be exercised.
describe('PR D: rookie lockout and contract eligibility through the real worker', () => {
  const LY = 2026;
  const draftedAt = (index) => {
    const c = generateSlottedRookieContract(10, LY);
    return { ...c, years: 4 - index, yearsRemaining: 4 - index, baseAnnual: c.nonProratedSalaryByYear[index] };
  };
  const udfaAt = (index) => {
    const c = buildUdfaContract({ startLeagueYear: LY });
    return { ...c, years: 3 - index, yearsRemaining: 3 - index, baseAnnual: c.nonProratedSalaryByYear[index] };
  };
  // A pool of user-team veterans whose contracts are replaced per case.
  let pool;
  let next = 0;
  const fresh = (contract, extra = {}) => {
    const p = pool[next++ % pool.length];
    cache.updatePlayer(p.id, { contract, tradeRequest: null, holdout: null, extensionDecision: null, isTagged: false, ...extra });
    return cache.getPlayer(p.id);
  };
  const setPhase = (phase) => cache.setMeta({ phase });

  beforeAll(() => {
    pool = cache.getPlayersByTeam(USER)
      .filter((p) => p.id !== state.userRookieId && p.contract?.rookieContractType == null)
      .slice(0, 12);
    expect(pool.length).toBeGreaterThanOrEqual(8);
  });

  it('OFFER_EXTENSION_TO_WITHDRAW: locked rookie → ROOKIE_LOCKOUT with no morale or trade-request change; unlocked → withdrawn', async () => {
    const request = { status: 'pending', requestedSeason: 's1', requestedWeek: 3, stonewalledWeeks: 1, reason: 'playing_time' };
    for (const [label, contract] of [['drafted index 2', draftedAt(2)], ['UDFA index 1', udfaAt(1)]]) {
      setPhase('regular');
      const p = fresh(contract, { tradeRequest: request, morale: 41 });
      const before = JSON.stringify({ tr: p.tradeRequest, m: p.morale, me: p.moraleEvents ?? null });
      const blocked = await send(toWorker.OFFER_EXTENSION_TO_WITHDRAW, { playerId: p.id });
      expect(blocked.type, label).toBe(toUI.ERROR);
      expect(payloadOf(blocked), label).toMatchObject({ code: 'ROOKIE_LOCKOUT' });
      expect(payloadOf(blocked).message).toMatch(/rookie contract/);
      const after = cache.getPlayer(p.id);
      expect(JSON.stringify({ tr: after.tradeRequest, m: after.morale, me: after.moraleEvents ?? null }), label).toBe(before);

      // Same contract once the lockout season is complete (re-signing window).
      setPhase('offseason_resign');
      const ok = await send(toWorker.OFFER_EXTENSION_TO_WITHDRAW, { playerId: p.id });
      expect(ok.type, label).toBe(toUI.STATE_UPDATE);
      expect(cache.getPlayer(p.id).tradeRequest.status, label).toBe('withdrawn');
    }

    // Year 1 drafted rookie in the re-signing window is still locked.
    setPhase('offseason_resign');
    const y1 = fresh(draftedAt(0), { tradeRequest: request });
    const y1Res = await send(toWorker.OFFER_EXTENSION_TO_WITHDRAW, { playerId: y1.id });
    expect(payloadOf(y1Res)).toMatchObject({ code: 'ROOKIE_LOCKOUT' });
    expect(cache.getPlayer(y1.id).tradeRequest.status).toBe('pending');
  }, 120000);

  it('OFFER_EXTENSION_TO_WITHDRAW reads contract.years before the stale legacy mirrors', async () => {
    setPhase('regular');
    const vet = fresh({ baseAnnual: 6, signingBonus: 0, years: 3, yearsRemaining: 3, yearsTotal: 3 },
      { tradeRequest: { status: 'pending', reason: 'scheme_fit', stonewalledWeeks: 0 } });
    cache.updatePlayer(vet.id, { contractYearsLeft: 1 }); // stale mirror, no contract patch → no resync
    expect(cache.getPlayer(vet.id).contractYearsLeft).toBe(1);
    const res = await send(toWorker.OFFER_EXTENSION_TO_WITHDRAW, { playerId: vet.id });
    expect(res.type).toBe(toUI.ERROR);
    expect(payloadOf(res).message).toMatch(/> 2 years remaining/);
    expect(cache.getPlayer(vet.id).tradeRequest.status).toBe('pending');
  }, 60000);

  it('GET_EXTENSION_ASK carries the rookie lockout detail; quote and commit stay hard-blocked', async () => {
    setPhase('regular');
    const p = fresh(draftedAt(1));
    const ask = payloadOf(await send(toWorker.GET_EXTENSION_ASK, { playerId: p.id })).ask;
    expect(ask.rookieLockout).toMatchObject({ locked: true, code: 'ROOKIE_LOCKOUT', reason: 'before_unlock_season', index: 1, unlockIndex: 2 });
    const quote = payloadOf(await dispatchWorker(toWorker.GET_EXTENSION_QUOTE, { playerId: p.id, teamId: USER }));
    expect(quote).toMatchObject({ canCommit: false, blockCode: 'ROOKIE_LOCKOUT' });
    const ext = payloadOf(await dispatchWorker(toWorker.EXTEND_CONTRACT, { playerId: p.id, teamId: USER, contract: { years: 4, yearsTotal: 4, baseAnnual: 30, signingBonus: 10, guaranteedPct: 0.9 } }));
    expect(ext).toMatchObject({ status: 'declined', rejectionCode: 'ROOKIE_LOCKOUT' });

    const vet = fresh({ baseAnnual: 6, signingBonus: 0, years: 1, yearsRemaining: 1, yearsTotal: 3 });
    const vetAsk = payloadOf(await send(toWorker.GET_EXTENSION_ASK, { playerId: vet.id })).ask;
    expect(vetAsk.rookieLockout).toMatchObject({ locked: false, reason: 'not_rookie_contract' });
  }, 60000);

  it("APPLY_FRANCHISE_TAG: only years === 1 contracts, in offseason_resign or legacy 'offseason'", async () => {
    const tag = (id) => send(toWorker.APPLY_FRANCHISE_TAG, { playerId: id, teamId: USER });
    setPhase('offseason_resign');
    const refused = [
      ['drafted Year 1 (years 4)', draftedAt(0)],
      ['drafted Year 3 (years 2, renegotiation unlocked)', draftedAt(2)],
      ['UDFA Year 2 (years 2)', udfaAt(1)],
      ['years 0', { ...draftedAt(3), years: 0, yearsRemaining: 0 }],
      ['years missing', (() => { const { years, yearsRemaining, ...rest } = draftedAt(3); return rest; })()],
      ['veteran years 2', { baseAnnual: 9, signingBonus: 0, years: 2, yearsRemaining: 2, yearsTotal: 4 }],
    ];
    for (const [label, contract] of refused) {
      const p = fresh(contract);
      const before = JSON.stringify(cache.getPlayer(p.id).contract);
      const res = await tag(p.id);
      expect(res.type, label).toBe(toUI.ERROR);
      expect(payloadOf(res), label).toMatchObject({ code: 'TAG_NOT_EXPIRING' });
      expect(JSON.stringify(cache.getPlayer(p.id).contract), label).toBe(before);
      expect(cache.getPlayer(p.id).isTagged, label).toBe(false);
    }

    // Drafted rookie finishing Year 4: the real drafted rookie from the matrix.
    const real = cache.getPlayer(state.userRookieId);
    expect(real.contract).toMatchObject({ years: 1, rookieContractType: 'drafted' });
    const realRes = await tag(real.id);
    expect(realRes.type, JSON.stringify(payloadOf(realRes))).toBe(toUI.STATE_UPDATE);
    expect(cache.getPlayer(real.id)).toMatchObject({ isTagged: true, extensionDecision: 'tagged' });
    expect(cache.getPlayer(real.id).contract).toMatchObject({ years: 1, yearsTotal: 1 });

    // UDFA finishing Year 3, legacy 'offseason' phase.
    setPhase('offseason');
    const udfa = fresh(udfaAt(2));
    const udfaRes = await tag(udfa.id);
    expect(udfaRes.type, JSON.stringify(payloadOf(udfaRes))).toBe(toUI.STATE_UPDATE);
    expect(cache.getPlayer(udfa.id)).toMatchObject({ isTagged: true, extensionDecision: 'tagged' });

    // Expiring contract outside the re-signing window: still refused by phase.
    setPhase('regular');
    const outOfWindow = fresh(udfaAt(2));
    const phaseRes = await tag(outOfWindow.id);
    expect(phaseRes.type).toBe(toUI.ERROR);
    expect(payloadOf(phaseRes).message).toMatch(/re-signing phase/);
  }, 180000);

  it('UPDATE_PLAYER_MANAGEMENT rejects every RECOMMITTED decision and keeps let_walk / deferred / null', async () => {
    setPhase('offseason_resign');
    const p = fresh(draftedAt(2), { extensionDecision: 'pending' });
    for (const decision of ['extended', 'tagged', 'franchise_tagged', 'rfa_tendered']) {
      const res = await send(toWorker.UPDATE_PLAYER_MANAGEMENT, { playerId: p.id, teamId: USER, updates: { extensionDecision: decision } });
      expect(res.type, decision).toBe(toUI.ERROR);
      expect(payloadOf(res), decision).toMatchObject({ code: 'DECISION_REQUIRES_COMMIT' });
      expect(cache.getPlayer(p.id).extensionDecision, decision).toBe('pending');
    }
    for (const decision of ['let_walk', 'deferred', null]) {
      const res = await send(toWorker.UPDATE_PLAYER_MANAGEMENT, { playerId: p.id, teamId: USER, updates: { extensionDecision: decision } });
      expect(res.type, String(decision)).toBe(toUI.STATE_UPDATE);
      expect(cache.getPlayer(p.id).extensionDecision, String(decision)).toBe(decision);
    }
    // Rejected recommitments cannot freeze the index: one expiry still moves 2 → 3.
    const current = cache.getPlayer(p.id);
    expect(getRookieLockoutDetail(current, { phase: 'offseason_resign' }).index).toBe(2);
    const plan = planContractExpiry([current]);
    expect(plan.retained).toEqual([]);
    expect(plan.decrements.map((d) => d.contract.years)).toEqual([1]);
  }, 120000);

  it('view state: rookieLockout comes from the RAW contract (years 0 stays invalid_year_index), not the clamped view contract', async () => {
    setPhase('regular');
    const raw = { ...draftedAt(3), years: 0, yearsRemaining: 0 };
    const p = fresh(raw);
    const other = pool.find((x) => x.id !== p.id);
    // Any STATE_UPDATE carries teams[].roster once a roster contract changed.
    const res = await send(toWorker.UPDATE_PLAYER_MANAGEMENT, { playerId: other.id, teamId: USER, updates: { extensionDecision: 'deferred' } });
    expect(res.type).toBe(toUI.STATE_UPDATE);
    const view = payloadOf(res);
    const team = (view.teams ?? []).find((t) => Number(t.id) === Number(USER));
    expect(team, 'user team in the STATE_UPDATE delta').toBeTruthy();
    const row = team.roster.find((r) => String(r.id) === String(p.id));
    expect(row.contract.rookieLockout).toMatchObject({ locked: true, code: 'ROOKIE_LOCKOUT', viewPhase: 'regular' });
    expect(row.contract.rookieLockout.reason).toMatch(/^invalid_year_index/);
    // The normalized contract would have clamped years to 1 and looked valid.
    const clamped = normalizeContractDetails(raw, {});
    expect(clamped.years).toBe(1);
    expect(getRookieLockoutDetail({ contract: clamped }, { phase: 'regular' }).reason).not.toMatch(/^invalid_year_index/);

    // A veteran contract keeps its shape (no rookieLockout added in view state).
    const vetRow = team.roster.find((r) => r.contract && r.contract.rookieContractType == null);
    expect(vetRow.contract.rookieLockout).toBeUndefined();
  }, 60000);

  it('traded rookie keeps his lockout; legacy rookie without rookieContractType stays unlocked; both survive save/reload', async () => {
    setPhase('regular');
    const aiTeamId = state.aiTeamId;
    const aiPlayer = cache.getPlayersByTeam(aiTeamId).find((x) => x.contract?.rookieContractType == null);
    cache.updatePlayer(aiPlayer.id, { contract: draftedAt(1), tradeRequest: null });
    const beforeTrade = getRookieLockoutDetail(cache.getPlayer(aiPlayer.id), { phase: 'regular' });
    // A trade changes only teamId (trade-logic executeTrade); apply the same patch.
    cache.updatePlayer(aiPlayer.id, { teamId: USER });
    const traded = cache.getPlayer(aiPlayer.id);
    expect(getRookieLockoutDetail(traded, { phase: 'regular' })).toEqual(beforeTrade);
    expect(payloadOf(await dispatchWorker(toWorker.GET_EXTENSION_QUOTE, { playerId: traded.id, teamId: USER }))).toMatchObject({ blockCode: 'ROOKIE_LOCKOUT' });

    const legacy = fresh({ baseAnnual: 1.1, signingBonus: 0.2, years: 4, yearsRemaining: 4, yearsTotal: 4, rookieScale: true });
    expect(getRookieLockoutDetail(cache.getPlayer(legacy.id), { phase: 'regular' })).toMatchObject({ locked: false, reason: 'not_rookie_contract' });
    const legacyQuote = payloadOf(await dispatchWorker(toWorker.GET_EXTENSION_QUOTE, { playerId: legacy.id, teamId: USER }));
    expect(legacyQuote.blockCode ?? null).not.toBe('ROOKIE_LOCKOUT');

    await dispatchWorker(toWorker.SAVE_NOW);
    await dispatchWorker(toWorker.LOAD_SAVE, { leagueId });
    expect(getRookieLockoutDetail(cache.getPlayer(traded.id), { phase: cache.getMeta().phase })).toEqual(beforeTrade);
    expect(String(cache.getPlayer(traded.id).teamId)).toBe(String(USER));
    expect(getRookieLockoutDetail(cache.getPlayer(legacy.id), { phase: cache.getMeta().phase }).locked).toBe(false);
  }, 180000);

  it("legacy save resting in phase 'offseason': drafted index 2 and UDFA index 1 unlock, and the state round-trips a reload", async () => {
    setPhase('offseason');
    const drafted = fresh(draftedAt(2));
    const udfa = fresh(udfaAt(1));
    const opt = { ...draftedAt(2), fifthYearOptionEligible: true, fifthYearOptionExercised: false };
    const withOption = fresh(opt);
    for (const p of [drafted, udfa, withOption]) {
      const quote = payloadOf(await dispatchWorker(toWorker.GET_EXTENSION_QUOTE, { playerId: p.id, teamId: USER }));
      expect(quote.blockCode ?? null).not.toBe('ROOKIE_LOCKOUT');
    }
    await dispatchWorker(toWorker.SAVE_NOW);
    const loaded = await dispatchWorker(toWorker.LOAD_SAVE, { leagueId });
    expect(loaded.type).toBe(toUI.FULL_STATE);
    expect(cache.getMeta().phase).toBe('offseason');
    for (const p of [drafted, udfa, withOption]) {
      expect(getRookieLockoutDetail(cache.getPlayer(p.id), { phase: cache.getMeta().phase }).locked).toBe(false);
    }
    // Fifth-year option flags are untouched by the lockout path.
    expect(cache.getPlayer(withOption.id).contract).toMatchObject({ fifthYearOptionEligible: true, fifthYearOptionExercised: false });
    // The full view state after reload carries the same unlocked detail.
    const team = payloadOf(loaded).teams.find((t) => Number(t.id) === Number(USER));
    const row = team.roster.find((r) => String(r.id) === String(drafted.id));
    expect(row.contract.rookieLockout).toMatchObject({ locked: false, reason: 'unlocked', viewPhase: 'offseason' });
  }, 180000);
});
