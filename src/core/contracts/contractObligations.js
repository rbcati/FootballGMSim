/**
 * contractObligations.js
 *
 * Pure helper layer for salary-cap and contract-obligation calculations.
 * All functions are stateless and side-effect-free — safe to call from
 * UI components, tests, or worker logic without touching IndexedDB.
 *
 * Dead-cap PERSISTENCE is not the responsibility of this module.
 * Persistence already lives on team.deadCap / team.deadMoneyNextYear
 * and is updated by worker.js handleReleasePlayer.
 *
 * Post-June-1 split logic (deferred vs current-year dead cap) is
 * implemented in worker.js and is NOT duplicated here.
 * calculateReleaseDeadCap returns the pre-June-1 total for display/preview.
 */

import {
  normalizeContractDetails,
  calculateContractCapHit,
} from './realisticContracts.js';
import { getContractSchedule } from './contractYears.js';
import { roundToDollarM, combineCapAmounts } from './capPrecision.js';

function n(v, d = 0) {
  const x = Number(v);
  return Number.isFinite(x) ? x : d;
}

function round2(v) {
  return Math.round(n(v, 0) * 100) / 100;
}

/**
 * Normalize a contract OR a player-with-contract into the canonical
 * ContractDetails shape from realisticContracts.js.
 *
 * Accepts either:
 *   - A player object with a nested `contract` field
 *   - A plain contract object (with baseAnnual / signingBonus / yearsTotal / …)
 *   - A legacy flat player object (with baseAnnual / salary / years at root)
 */
export function normalizeContract(contractOrPlayer = {}) {
  if (contractOrPlayer?.contract && typeof contractOrPlayer.contract === 'object') {
    return normalizeContractDetails(contractOrPlayer.contract, contractOrPlayer);
  }
  return normalizeContractDetails(contractOrPlayer, {});
}

/**
 * Returns the number of years remaining on the player's contract.
 * Falls back safely: yearsRemaining → years → yearsTotal → 1.
 */
export function getContractYearsRemaining(player = {}) {
  return normalizeContract(player).yearsRemaining;
}

/**
 * Returns the annual base salary for the player, excluding bonus proration.
 * Legacy saves that stored total value in `salary` are handled by
 * normalizeContractDetails' deriveAnnualFromLegacy path.
 */
export function getAnnualBaseSalary(player = {}) {
  return normalizeContract(player).baseAnnual;
}

/**
 * Returns the per-year prorated signing bonus.
 *   proratedBonus = signingBonus / yearsTotal
 *
 * Returns 0 if the player has no signing bonus.
 * Missing fields default to 0 / 1 so legacy saves are unaffected.
 */
export function getAnnualBonusProration(player = {}) {
  const c = normalizeContract(player);
  const schedule = getContractSchedule(c);
  if (schedule.status === 'scheduled') {
    // Rookie-scale bonus: prorated over bonusProrationYears (never re-spread by
    // a longer yearsTotal), carried at whole-dollar precision.
    return schedule.index < schedule.bonusProrationYears
      ? roundToDollarM(c.signingBonus / schedule.bonusProrationYears)
      : 0;
  }
  return round2(c.signingBonus / Math.max(1, c.yearsTotal));
}

/**
 * Returns the active cap hit for the player in the current season.
 *   capHit = baseAnnual + proratedBonus + likely incentives
 *
 * Delegates to calculateContractCapHit, which already handles incentives.
 * Legacy flat-salary players (no bonus) produce the same result as before.
 */
export function getActiveCapHit(player = {}) {
  const c = normalizeContract(player);
  return calculateContractCapHit(c);
}

/**
 * Computes the dead cap that would result from releasing this player
 * using simple linear proration (pre-June-1 assumption):
 *
 *   yearlyProration = signingBonus / yearsTotal
 *   deadCapTotal    = yearlyProration × yearsRemaining
 *
 * Returns:
 *   yearlyProration  — prorated bonus per year
 *   deadCapThisYear  — current-year dead cap (pre-June-1 = full remaining)
 *   deadCapDeferred  — always 0 here; post-June-1 split is in worker.js
 *   total            — alias for deadCapThisYear
 *
 * Post-June-1 note: when releasing in free_agency / draft / regular / playoffs
 * phases, worker.js handleReleasePlayer already splits the dead cap correctly
 * using Constants.SALARY_CAP.POST_JUNE1_PHASES.  This helper is for display
 * previews and unit tests — it returns the conservative (worst-case) total.
 */
export function calculateReleaseDeadCap(player = {}) {
  const c = normalizeContract(player);
  const schedule = getContractSchedule(c);
  if (schedule.status === 'scheduled') {
    const yearlyProration = roundToDollarM(c.signingBonus / schedule.bonusProrationYears);
    const remainingProrationYears = Math.max(0, schedule.bonusProrationYears - schedule.index);
    const total = roundToDollarM(yearlyProration * remainingProrationYears);
    return { yearlyProration, deadCapThisYear: total, deadCapDeferred: 0, total };
  }
  const yearlyProration = round2(c.signingBonus / Math.max(1, c.yearsTotal));
  const total = round2(yearlyProration * Math.max(0, c.yearsRemaining));
  return {
    yearlyProration,
    deadCapThisYear: total,
    deadCapDeferred: 0,
    total,
  };
}

/**
 * Aggregates all cap obligations for a team.
 *
 * Inputs:
 *   team           — team object (team.deadCap, team.staffPayroll, team.capTotal)
 *   players        — array of player objects on this team's roster
 *   leagueSettings — optional { salaryCap | currentSalaryCap } override
 *
 * Returns:
 *   playerPayroll  — sum of active cap hits across the roster
 *   deadCap        — current-year dead cap from team record (defaults to 0)
 *   staffPayroll   — coaching/staff payroll from team record (defaults to 0)
 *   totalCapUsed   — playerPayroll + deadCap + staffPayroll
 *   capTotal       — hard cap ceiling
 *   capRoom        — capTotal - totalCapUsed
 *   overCap        — boolean
 */
export function calculateTeamCapObligations(team = {}, players = [], leagueSettings = {}) {
  const capTotal = n(
    team?.capTotal
      ?? leagueSettings?.salaryCap
      ?? leagueSettings?.currentSalaryCap,
    301.2,
  );
  const deadCap = n(team?.deadCap, 0);
  const staffPayroll = n(team?.staffPayroll, 0);
  const parts = splitPlayerCapHits(players);
  const legacyPlayerPayroll = round2(parts.legacy);
  const legacyTotal = round2(legacyPlayerPayroll + deadCap + staffPayroll);
  const totalCapUsed = combineCapAmounts(legacyTotal, parts.exact);

  return {
    playerPayroll: combineCapAmounts(legacyPlayerPayroll, parts.exact),
    deadCap,
    staffPayroll,
    totalCapUsed,
    capTotal,
    capRoom: combineCapAmounts(round2(capTotal - legacyTotal), -parts.exact),
    overCap: totalCapUsed > capTotal,
  };
}

/**
 * Sum players' active cap hits as { legacy, exact }: veteran contracts on the
 * $0.01M pipeline, scheduled rookie contracts at whole-dollar precision.
 */
function splitPlayerCapHits(players = []) {
  let legacy = 0;
  let exact = 0;
  for (const p of Array.isArray(players) ? players : []) {
    const hit = getActiveCapHit(p);
    if (getContractSchedule(normalizeContract(p)).status === 'scheduled') exact += hit;
    else legacy += hit;
  }
  return { legacy, exact: roundToDollarM(exact) };
}

/**
 * Canonical salary-cap snapshot for legal-compliance decisions.
 *
 * This is the SINGLE source of truth shared by AI cap planning and the
 * pre-advance legality gate. It intentionally mirrors the legality gate's
 * equation exactly (see teamValidation.validateLeagueTeamLegality):
 *
 *   rosterCap      = Σ getActiveCapHit(rosterPlayer)     (active contracts only)
 *   deadCap        = team.deadCap                          (current-year dead money)
 *   totalCommitted = rosterCap + deadCap + pendingCommitments
 *   capRoom        = salaryCap - totalCommitted
 *
 * Staff payroll is deliberately EXCLUDED — the legality gate does not count it
 * toward cap compliance, so neither may the planner (otherwise the AI would
 * over-cut chasing a stricter ceiling than the gate enforces).
 *
 * The legal ceiling is the live economy cap; the planning target subtracts an
 * optional difficulty buffer. The buffer is advisory only — it must never be
 * used as the legal ceiling.
 *
 * @param {object}  args
 * @param {object}  args.team               team record (reads team.deadCap and
 *                                          team.staffPayroll: coaching/front-office
 *                                          salaries count against the same cap, as
 *                                          in the worker's recalculateTeamCap)
 * @param {Array}   args.roster             active roster players
 * @param {number}  args.salaryCap          live legal salary cap ($M)
 * @param {number} [args.targetBuffer=0]    planning buffer below the legal cap
 * @param {boolean} [args.includeStaffPayroll=true] false measures only what the
 *                                          shared legality gate charges (player cap
 *                                          hits + dead money), e.g. for invariants
 *                                          that mirror that gate.
 * @param {number} [args.pendingCommitments=0] cap that legally counts now but is
 *                                          not yet on the roster (e.g. reserved
 *                                          offers). Included in totalCommitted.
 * @returns {{
 *   salaryCap:number, rosterCap:number, deadCap:number, staffPayroll:number, pendingCommitments:number,
 *   totalCommitted:number, capRoom:number, legalLimit:number, targetBuffer:number,
 *   targetCommitted:number, targetRoom:number,
 *   isLegallyCompliant:boolean, isWithinPlanningTarget:boolean,
 *   overageVsLegal:number, overageVsTarget:number
 * }}
 */
export function buildTeamCapSnapshot({
  team = {},
  roster = [],
  salaryCap,
  targetBuffer = 0,
  pendingCommitments = 0,
  includeStaffPayroll = true,
} = {}) {
  const legalLimit = n(salaryCap, 301.2);
  const parts = splitPlayerCapHits(roster ?? []);
  const legacyRosterCap = round2(parts.legacy);
  const rosterCap = combineCapAmounts(legacyRosterCap, parts.exact);
  const deadCap = Math.max(0, n(team?.deadCap, 0));
  const staffPayroll = includeStaffPayroll ? Math.max(0, n(team?.staffPayroll, 0)) : 0;
  // Pending commitments (e.g. the projected rookie cap reserve) are carried at
  // the same whole-dollar precision as rookie cap hits, so a draft pick moves
  // an amount from pending to the roster without any rounding residue.
  const pending = roundToDollarM(Math.max(0, n(pendingCommitments, 0)));
  const legacyCommitted = round2(legacyRosterCap + deadCap + staffPayroll);
  const exactCommitted = roundToDollarM(parts.exact + pending);
  const totalCommitted = combineCapAmounts(legacyCommitted, exactCommitted);
  const capRoom = combineCapAmounts(round2(legalLimit - legacyCommitted), -exactCommitted);
  const buffer = Math.max(0, n(targetBuffer, 0));
  const targetCommitted = round2(legalLimit - buffer);
  const targetRoom = combineCapAmounts(round2(targetCommitted - legacyCommitted), -exactCommitted);

  return {
    salaryCap: legalLimit,
    rosterCap,
    deadCap,
    staffPayroll,
    pendingCommitments: pending,
    totalCommitted,
    capRoom,
    legalLimit,
    targetBuffer: buffer,
    targetCommitted,
    targetRoom,
    isLegallyCompliant: totalCommitted <= legalLimit,
    isWithinPlanningTarget: totalCommitted <= targetCommitted,
    overageVsLegal: Math.max(0, combineCapAmounts(round2(legacyCommitted - legalLimit), exactCommitted)),
    overageVsTarget: Math.max(0, combineCapAmounts(round2(legacyCommitted - targetCommitted), exactCommitted)),
  };
}

/**
 * Pure cap-affordability check for a proposed new contract.
 * Does NOT mutate state.
 *
 * Parameters:
 *   team           — team object (capTotal, deadCap, staffPayroll)
 *   players        — current roster array
 *   contract       — proposed contract { baseAnnual, signingBonus, yearsTotal, … }
 *   leagueSettings — optional { salaryCap | currentSalaryCap }
 *
 * Returns { ok, capRoom, projectedCap, capTotal, reason }
 *   ok          — true if the deal fits under the cap
 *   capRoom     — remaining cap after the deal (negative = over cap)
 *   projectedCap — total cap used after adding this contract
 *   reason      — human-readable explanation string
 *
 * Legacy saves without bonus/deadCap fields default to 0 via
 * normalizeContractDetails, so behaviour is identical to the pre-V1 system.
 */
export function canTeamAffordContract(team = {}, players = [], contract = {}, leagueSettings = {}) {
  const obligations = calculateTeamCapObligations(team, players, leagueSettings);
  const normalizedNew = normalizeContractDetails(contract);
  const newHit = calculateContractCapHit(normalizedNew);
  const newIsExact = getContractSchedule(normalizedNew).status === 'scheduled';
  // Keep the legacy ($0.01M) and exact (whole-dollar) parts apart so a
  // veteran signing is priced exactly as before and rookie amounts are never
  // rounded away.
  const parts = splitPlayerCapHits(players);
  const legacyTotal = round2(round2(parts.legacy) + obligations.deadCap + obligations.staffPayroll);
  const legacyProjected = newIsExact ? legacyTotal : round2(legacyTotal + newHit);
  const exactProjected = roundToDollarM(parts.exact + (newIsExact ? newHit : 0));
  const projectedCap = combineCapAmounts(legacyProjected, exactProjected);
  const capRoom = combineCapAmounts(round2(obligations.capTotal - legacyProjected), -exactProjected);
  const ok = projectedCap <= obligations.capTotal;

  const reason = ok
    ? `Contract fits. Projected cap used: $${projectedCap.toFixed(1)}M / $${obligations.capTotal.toFixed(1)}M ($${capRoom.toFixed(1)}M remaining).`
    : `Over cap by $${Math.abs(capRoom).toFixed(1)}M. Projected: $${projectedCap.toFixed(1)}M / $${obligations.capTotal.toFixed(1)}M.`;

  return { ok, capRoom, projectedCap, capTotal: obligations.capTotal, reason };
}
