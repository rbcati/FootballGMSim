import { getContractSchedule } from './contractYears.js';
import { round2 as roundCents, roundToDollarM, combineCapAmounts } from './capPrecision.js';

const TAG_TYPES = ['none', 'franchise', 'transition'];

/**
 * @typedef {Object} ContractIncentive
 * @property {string} key
 * @property {string} label
 * @property {number} amount
 * @property {'likely'|'unlikely'} capTreatment
 * @property {number} target
 * @property {string} metric
 */

/**
 * @typedef {Object} ContractDetails
 * @property {number} years
 * @property {number} yearsTotal
 * @property {number} yearsRemaining
 * @property {number} baseAnnual
 * @property {number} signingBonus
 * @property {number} guaranteedPct
 * @property {number} guaranteedMoney
 * @property {number} optionBonus
 * @property {number} optionYear
 * @property {boolean} hasNoTradeClause
 * @property {'none'|'franchise'|'transition'} tagType
 * @property {boolean} rookieScale
 * @property {boolean} fifthYearOptionEligible
 * @property {boolean} fifthYearOptionExercised
 * @property {boolean} restrictedFreeAgent
 * @property {ContractIncentive[]} incentives
 */

/**
 * @typedef {Object} FacilityUpgrade
 * @property {'training'|'medical'|'scouting'} key
 * @property {number} level
 * @property {number} annualCost
 * @property {number} projectedReturn
 */

/**
 * @typedef {Object} Financials
 * @property {number} ticketSales
 * @property {number} merchandise
 * @property {number} broadcasting
 * @property {number} sponsorships
 * @property {number} facilities
 * @property {number} staffPayroll
 * @property {number} playerPayroll
 * @property {number} deadCap
 * @property {number} netCashFlow
 * @property {FacilityUpgrade[]} facilityUpgrades
 */

function n(v, fb = 0) {
  const num = Number(v);
  return Number.isFinite(num) ? num : fb;
}

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

function hasFinite(v) {
  return Number.isFinite(Number(v));
}


function normalizeIncentives(incentives = []) {
  if (!Array.isArray(incentives)) return [];
  return incentives
    .map((row, idx) => ({
      key: String(row?.key ?? `inc_${idx}`),
      label: String(row?.label ?? 'Performance milestone'),
      amount: Math.max(0, n(row?.amount, 0)),
      capTreatment: row?.capTreatment === 'unlikely' ? 'unlikely' : 'likely',
      target: Math.max(0, n(row?.target, 0)),
      metric: String(row?.metric ?? 'season_award'),
    }))
    .slice(0, 8);
}

export function normalizeContractDetails(contract = {}, player = {}) {
  const yearsTotal = Math.max(1, Math.round(n(contract?.yearsTotal ?? contract?.years ?? player?.yearsTotal ?? player?.years, 1)));
  // contract.years is the authority (core/contracts/contractYears.js); a stale
  // yearsRemaining copy must not override it in the roster view (D4).
  const yearsRemaining = clamp(Math.round(n(contract?.years ?? contract?.yearsRemaining ?? player?.years ?? yearsTotal, yearsTotal)), 1, yearsTotal);
  const baseAnnual = Math.max(0, n(contract?.baseAnnual ?? player?.baseAnnual ?? contract?.salary ?? player?.salary, 0));
  const signingBonus = Math.max(0, n(contract?.signingBonus ?? player?.signingBonus, 0));
  const guaranteedPct = clamp(n(contract?.guaranteedPct ?? player?.guaranteedPct, 0), 0, 1);
  const guaranteedMoney = Math.max(0, n(contract?.guaranteedMoney, (baseAnnual * yearsTotal + signingBonus) * guaranteedPct));
  const optionYear = clamp(Math.round(n(contract?.optionYear, 0)), 0, yearsTotal);
  const tagType = TAG_TYPES.includes(contract?.tagType) ? contract.tagType : (player?.isTagged ? 'franchise' : 'none');

  return {
    years: yearsRemaining,
    yearsTotal,
    yearsRemaining,
    baseAnnual,
    signingBonus,
    guaranteedPct,
    guaranteedMoney,
    optionBonus: Math.max(0, n(contract?.optionBonus, 0)),
    optionYear,
    hasNoTradeClause: !!contract?.hasNoTradeClause,
    tagType,
    rookieScale: !!contract?.rookieScale,
    fifthYearOptionEligible: !!contract?.fifthYearOptionEligible,
    fifthYearOptionExercised: !!contract?.fifthYearOptionExercised,
    restrictedFreeAgent: !!contract?.restrictedFreeAgent,
    incentives: normalizeIncentives(contract?.incentives),
    // Rookie-scale schedule fields are carried through verbatim (never
    // repaired or clamped) so getContractSchedule can validate them; contracts
    // without them keep exactly the shape they always had.
    ...rookieScheduleFields(contract),
  };
}

function rookieScheduleFields(contract) {
  if (!contract || typeof contract !== 'object') return {};
  const out = {};
  if (contract.nonProratedSalaryByYear !== undefined) {
    out.nonProratedSalaryByYear = Array.isArray(contract.nonProratedSalaryByYear)
      ? contract.nonProratedSalaryByYear.slice()
      : contract.nonProratedSalaryByYear;
  }
  if (contract.bonusProrationYears !== undefined) out.bonusProrationYears = contract.bonusProrationYears;
  if (contract.rookieContractType !== undefined) out.rookieContractType = contract.rookieContractType;
  return out;
}

function scoreContractSource(source = {}) {
  let score = 0;
  if (hasFinite(source?.baseAnnual)) score += 4;
  if (hasFinite(source?.signingBonus)) score += 2;
  if (hasFinite(source?.yearsTotal ?? source?.years)) score += 2;
  if (hasFinite(source?.yearsRemaining)) score += 1;
  if (Array.isArray(source?.incentives) && source.incentives.length > 0) score += 1;
  return score;
}

function deriveAnnualFromLegacy(rawAnnual, yearsTotal) {
  const annual = Math.max(0, n(rawAnnual, 0));
  if (annual <= 80) return annual;
  if (yearsTotal > 1) {
    // Older saves sometimes persisted total value into "salary/amount".
    // If the value is implausibly large for one year, conservatively treat
    // it as a total deal value and convert to annual.
    return annual / yearsTotal;
  }
  return annual;
}

export function repairLegacyPlayerContract(player = {}) {
  const nested = (player?.contract && typeof player.contract === 'object') ? player.contract : {};
  const inferredYearsTotal = Math.max(1, Math.round(n(
    nested?.yearsTotal ?? nested?.years ?? player?.yearsTotal ?? player?.years ?? 1,
    1,
  )));

  const nestedAnnualCandidate = nested?.baseAnnual ?? nested?.salary ?? nested?.amount ?? nested?.capHit;
  const flatAnnualCandidate = player?.baseAnnual ?? player?.salary ?? player?.amount ?? player?.capHit;

  const flat = {
    yearsTotal: player?.yearsTotal ?? player?.years ?? inferredYearsTotal,
    yearsRemaining: player?.yearsRemaining ?? player?.years,
    baseAnnual: deriveAnnualFromLegacy(flatAnnualCandidate, inferredYearsTotal),
    signingBonus: player?.signingBonus ?? player?.bonus ?? 0,
    guaranteedPct: player?.guaranteedPct,
  };

  const nestedForScore = {
    ...nested,
    baseAnnual: deriveAnnualFromLegacy(nestedAnnualCandidate, inferredYearsTotal),
  };

  const nestedScore = scoreContractSource(nestedForScore);
  const flatScore = scoreContractSource(flat);
  const nestedHasCore = hasFinite(nestedForScore?.baseAnnual) || hasFinite(nestedForScore?.salary) || hasFinite(nestedForScore?.amount);
  const useNested = nestedHasCore ? nestedScore >= (flatScore - 1) : nestedScore >= flatScore;
  const source = useNested ? nestedForScore : flat;
  const normalized = normalizeContractDetails(source, player);
  // Repair may fill in a missing length but never lengthens a contract: when
  // the nested contract records its remaining years, that is the authority,
  // whatever stale legacy mirror (player.years) the scoring preferred.
  const nestedRemaining = Number(nested?.years ?? nested?.yearsRemaining);
  if (Number.isFinite(nestedRemaining) && nestedRemaining >= 1 && normalized.yearsRemaining > nestedRemaining) {
    normalized.yearsRemaining = nestedRemaining;
    normalized.years = nestedRemaining;
  }

  return {
    ...player,
    contract: normalized,
    // Keep legacy flat fields in sync for backward compatibility with old paths.
    baseAnnual: normalized.baseAnnual,
    signingBonus: normalized.signingBonus,
    years: normalized.yearsRemaining,
    yearsTotal: normalized.yearsTotal,
    guaranteedPct: normalized.guaranteedPct,
  };
}

export function normalizeLoadedLeagueContracts(league = {}) {
  const players = Array.isArray(league?.players) ? league.players : [];
  return {
    ...league,
    players: players.map((player) => repairLegacyPlayerContract(player)),
  };
}

/**
 * Article 13 salary-cap charge for one contract year.
 *
 * Unscheduled (veteran / legacy) contracts: baseAnnual + signingBonus /
 * yearsTotal + likely incentives, rounded to $0.01M — unchanged.
 *
 * Scheduled rookie-scale contracts: that year's non-prorated pay +
 * signingBonus / bonusProrationYears (only while the proration window runs)
 * + likely incentives, carried at whole-dollar (1e-6 $M) precision.
 *
 * `yearOffset` projects a future contract year (0 = current season). It
 * returns null past the end of the contract, or for a future year of a
 * contract whose schedule is invalid — never a Year-1 fallback.
 */
export function calculateContractCapHit(contract = {}, { includeLikelyIncentives = true, yearOffset = 0 } = {}) {
  const c = normalizeContractDetails(contract);
  const likelyIncentives = c.incentives
    .filter((inc) => inc.capTreatment === 'likely')
    .reduce((sum, inc) => sum + inc.amount, 0);
  const incentivesCharge = includeLikelyIncentives ? likelyIncentives : 0;
  const schedule = getContractSchedule(contract);
  if (schedule.status === 'scheduled') {
    if (!Number.isInteger(yearOffset) || yearOffset < 0 || yearOffset >= schedule.years) return null;
    const yearIndex = schedule.index + yearOffset;
    const base = yearOffset === 0 ? c.baseAnnual : schedule.byYear[yearIndex];
    const proratedBonus = yearIndex < schedule.bonusProrationYears ? c.signingBonus / schedule.bonusProrationYears : 0;
    return roundToDollarM(base + proratedBonus + incentivesCharge);
  }
  if (yearOffset !== 0) {
    if (!Number.isInteger(yearOffset) || yearOffset < 0) return null;
    if (schedule.status === 'invalid' || yearOffset >= c.yearsRemaining) return null;
  }
  const proratedBonus = c.signingBonus / Math.max(1, c.yearsTotal);
  return Math.round((c.baseAnnual + proratedBonus + incentivesCharge) * 100) / 100;
}

/**
 * Split a roster's cap hits into the legacy ($0.01M) part and the exact
 * whole-dollar part carried by scheduled rookie contracts.
 */
export function splitRosterCapHits(entries = [], hitFor = (entry) => calculateContractCapHit(entry?.contract ?? entry)) {
  let legacy = 0;
  let exact = 0;
  for (const entry of Array.isArray(entries) ? entries : []) {
    const hit = Number(hitFor(entry) ?? 0);
    const contract = entry?.contract ?? entry;
    if (getContractSchedule(contract).status === 'scheduled') exact += hit;
    else legacy += hit;
  }
  return { legacy, exact: roundToDollarM(exact) };
}

export function estimateHoldoutRisk(player = {}, teamContext = {}) {
  const c = normalizeContractDetails(player?.contract ?? {}, player);
  const personalityRisk = n(player?.personalityProfile?.holdoutRisk ?? player?.personality?.holdoutRisk, 20);
  const morale = clamp(n(player?.morale, 60), 0, 100);
  const marketValue = Math.max(c.baseAnnual, n(player?.extensionAsk?.baseAnnual, c.baseAnnual));
  const underpaidGap = Math.max(0, marketValue - c.baseAnnual);
  const successPressure = clamp(n(teamContext?.wins, 8) / 17, 0, 1);
  const score = clamp(
    personalityRisk * 0.6 +
    underpaidGap * 3.6 +
    (100 - morale) * 0.35 +
    successPressure * 12,
    0,
    100,
  );
  return {
    score: Math.round(score),
    tier: score >= 75 ? 'high' : score >= 45 ? 'medium' : 'low',
    shouldHoldout: score >= 78 && underpaidGap >= 3,
  };
}

/**
 * The NFL player salary-cap authority for one team.
 *
 * Player cap used = active player cap hits + current-year dead money. Staff
 * (coaching, scouting, training, front office) are a club operating expense,
 * not player cap: `staffPayroll` is reported back unchanged for expense
 * reporting and never enters capUsed, capSpace, overCap or the cap floor.
 * Veteran contracts and dead money run through the original $0.01M pipeline;
 * scheduled rookie cap hits are added on top at whole-dollar precision (see
 * capPrecision.js).
 */
export function calculateTeamPayroll({ roster = [], staffPayroll = 0, deadCap = 0, capFloor = 0, capLimit = 0 } = {}) {
  const { legacy, exact } = splitRosterCapHits(roster, (p) => calculateContractCapHit(p?.contract ?? p, { includeLikelyIncentives: true }));
  const dead = Math.max(0, n(deadCap, 0));
  const legacyTotal = legacy + dead;
  const totalPayroll = combineCapAmounts(roundCents(legacyTotal), exact);
  return {
    playerPayroll: combineCapAmounts(roundCents(legacy), exact),
    staffPayroll: Math.max(0, n(staffPayroll, 0)),
    deadCap: dead,
    // Player cap used (contracts + dead money). Kept under its historical name.
    totalPayroll,
    overCap: capLimit > 0 ? legacyTotal + exact > capLimit : false,
    belowFloor: capFloor > 0 ? legacyTotal + exact < capFloor : false,
    capSpace: capLimit > 0 ? combineCapAmounts(roundCents(capLimit - legacyTotal), -exact) : 0,
  };
}

/**
 * Club operating projection. Expenses are player cash (`payroll`, the player
 * cap used: contracts + dead money), staff salaries (`staffPayroll`, an
 * operating expense outside the player cap) and facilities. `deadCap` is the
 * dead-money part of `payroll`, reported separately; it is not charged twice.
 */
export function projectTeamFinancials({ marketSize = 1, wins = 8, fanApproval = 50, payroll = 0, staffPayroll = 0, deadCap = 0, facilityLevels = {} } = {}) {
  const market = clamp(n(marketSize, 1), 0.7, 1.4);
  const winBoost = clamp(n(wins, 8) / 17, 0, 1.1);
  const fanBoost = clamp(n(fanApproval, 50) / 100, 0.4, 1.2);
  const training = clamp(n(facilityLevels?.trainingLevel, 1), 1, 5);
  const medical = clamp(n(facilityLevels?.medicalLevel ?? facilityLevels?.trainingLevel, 1), 1, 5);
  const scouting = clamp(n(facilityLevels?.scoutingLevel, 1), 1, 5);

  const ticketSales = (95 * market) * (0.7 + winBoost * 0.45) * fanBoost;
  const merchandise = (38 * market) * (0.6 + winBoost * 0.5) * fanBoost;
  const broadcasting = 120 * (0.95 + market * 0.08);
  const sponsorships = (44 * market) * (0.8 + fanBoost * 0.4);
  const facilities = 6 + training * 2.2 + medical * 2 + scouting * 1.8;
  const playerCash = Math.max(0, n(payroll, 0));
  const staffCost = Math.max(0, n(staffPayroll, 0));
  const deadMoney = Math.min(playerCash, Math.max(0, n(deadCap, 0)));
  const netCashFlow = ticketSales + merchandise + broadcasting + sponsorships - playerCash - staffCost - facilities;

  return {
    ticketSales: round2(ticketSales),
    merchandise: round2(merchandise),
    broadcasting: round2(broadcasting),
    sponsorships: round2(sponsorships),
    facilities: round2(facilities),
    staffPayroll: round2(staffCost),
    playerPayroll: round2(playerCash - deadMoney),
    deadCap: round2(deadMoney),
    operatingExpenses: round2(playerCash + staffCost + facilities),
    netCashFlow: round2(netCashFlow),
    facilityUpgrades: [
      { key: 'training', level: training, annualCost: round2(training * 2.2), projectedReturn: round2(training * 1.5) },
      { key: 'medical', level: medical, annualCost: round2(medical * 2), projectedReturn: round2(medical * 1.3) },
      { key: 'scouting', level: scouting, annualCost: round2(scouting * 1.8), projectedReturn: round2(scouting * 1.2) },
    ],
  };
}

function round2(v) {
  return Math.round(n(v, 0) * 100) / 100;
}
