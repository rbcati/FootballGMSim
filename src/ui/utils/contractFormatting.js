import { formatMoneyM, toFiniteNumber } from './numberFormatting.js';
import { contractRemainingYears, isScheduledRookieContract } from '../../core/contracts/contractYears.js';
import { calculateContractCapHit, normalizeContractDetails } from '../../core/contracts/realisticContracts.js';

function normalizeSalaryUnit(value) {
  const raw = toFiniteNumber(value, null);
  if (raw == null) return null;
  if (Math.abs(raw) >= 1000) return raw / 1e6;
  return raw;
}

/**
 * Canonical remaining contract years for DISPLAY (D4/D14).
 *
 * The worker keeps `contract.years` as the authority and mirrors it into
 * `contract.yearsRemaining` and the legacy top-level `player.years` /
 * `player.contractYearsLeft` (see core/contracts/contractYears.js).
 * `contract.yearsTotal` is the ORIGINAL length of the deal — it never ticks
 * down — so it must never be shown as "years left": doing so froze every
 * contract at its signing length and showed a traded player with one year
 * left on a three-year deal as "3 yrs".
 */
export function contractYearsRemainingOf(contract, player = null) {
  const fromContract = contractRemainingYears(contract);
  if (fromContract != null) return fromContract;
  const legacy = toFiniteNumber(player?.contractYearsLeft ?? player?.yearsRemaining ?? player?.years, null);
  if (legacy != null) return legacy;
  return toFiniteNumber(contract?.yearsTotal ?? player?.yearsTotal, null);
}

/**
 * A rostered player's CURRENT-YEAR salary-cap hit, exactly as the worker counts
 * it toward team.capUsed (recalculateTeamCap → calculateTeamPayroll):
 * calculateContractCapHit(normalizeContractDetails(contract, player)) =
 * baseAnnual + signingBonus / yearsTotal + likely incentives.
 * `contract.baseAnnual` alone is NOT the cap hit (bonus proration and likely
 * incentives are included). Returns null when the player has no contract
 * record, rather than inventing a legacy $2M default.
 */
export function playerCurrentCapHit(player) {
  const contract = player?.contract;
  if (!contract || typeof contract !== 'object') return null;
  return calculateContractCapHit(normalizeContractDetails(contract, player), { includeLikelyIncentives: true });
}

/**
 * Display digits for a player's cap hit ($M). Scheduled rookie contracts are
 * carried at whole-dollar precision, so they show three decimals ($10.413M);
 * every other contract keeps the one-decimal display. Display only — the
 * stored value is never rounded here.
 */
export function capHitDisplayDigits(player) {
  return isScheduledRookieContract(player?.contract) ? 3 : 1;
}

export function contractYearsRemaining(player) {
  return contractYearsRemainingOf(player?.contract ?? null, player);
}

export function derivePlayerContractFinancials(player = {}) {
  const contract = player?.contract ?? {};
  const remaining = contractYearsRemaining(player);
  const yearsRemaining = remaining != null ? Math.max(0, remaining) : 1;
  // Original deal length, for signing-bonus proration only (never "years left").
  const yearsTotal = Math.max(1, yearsRemaining, toFiniteNumber(contract?.yearsTotal ?? player?.yearsTotal, 0));
  const annualSalary = normalizeSalaryUnit(
    contract?.baseAnnual
      ?? contract?.salary
      ?? contract?.annualSalary
      ?? contract?.capHit
      ?? player?.baseAnnual
      ?? player?.salary,
  );
  const signingBonus = Math.max(0, normalizeSalaryUnit(contract?.signingBonus ?? player?.signingBonus) ?? 0);
  const guaranteedPct = Math.max(0, toFiniteNumber(contract?.guaranteedPct ?? player?.guaranteedPct, 0));
  const capHit = annualSalary != null ? annualSalary + (signingBonus / yearsTotal) : null;
  const guaranteedMoney = annualSalary != null ? (annualSalary * yearsTotal + signingBonus) * guaranteedPct : null;
  const totalValue = annualSalary != null ? (annualSalary * yearsTotal) + signingBonus : null;
  return {
    yearsTotal,
    yearsRemaining,
    annualSalary,
    signingBonus,
    capHit,
    guaranteedMoney,
    totalValue,
    status: player?.status === 'free_agent' || player?.teamId == null ? 'free_agent' : 'signed',
    deadMoney: null,
  };
}

export function formatContractMoney(value, fallback = '—') {
  return formatMoneyM(value, fallback);
}
