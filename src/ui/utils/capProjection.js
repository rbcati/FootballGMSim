/**
 * Cap-hit math for the Financials screen.
 *
 * Contracts without rookie-schedule fields (veterans, legacy deals) keep the
 * screen's original formula exactly: baseAnnual + signingBonus / yearsTotal,
 * repeated for every remaining year.
 *
 * Contracts that carry rookie-schedule fields go through the engine's own
 * calculateContractCapHit, with the contract-year offset, so each future year
 * uses that year's scheduled salary. A year past the end of the contract, or a
 * future year of an invalid schedule, counts as $0: never the Year-1 value.
 */
import { calculateContractCapHit } from '../../core/contracts/realisticContracts.js';
import { getContractSchedule } from '../../core/contracts/contractYears.js';

export const FINANCIALS_PROJECTION_YEARS = 4;

/** True when the contract carries rookie-schedule fields (valid or not). */
export function usesScheduledCapPath(contract) {
  return getContractSchedule(contract).status !== 'unscheduled';
}

/** Legacy Financials formula, unchanged, for unscheduled contracts. */
function legacyCapHit(contract) {
  return (contract.baseAnnual ?? 0) + (contract.signingBonus ?? 0) / (contract.yearsTotal || 1);
}

/** Current-season cap hit shown on the Financials screen ($M). */
export function financialsCurrentCapHit(player) {
  const contract = player?.contract;
  if (!contract) return 0;
  if (!usesScheduledCapPath(contract)) return legacyCapHit(contract);
  return calculateContractCapHit(contract, { yearOffset: 0 }) ?? 0;
}

/**
 * Committed cap per projected season.
 * @param rows players enriched by FinancialsView (contract plus yearsRemaining,
 *   baseAnnual, signingBonus, yearsTotal copied from it).
 * @returns {{ yearOffset: number, committed: number }[]} yearOffset is 1-based
 *   (1 = current season), as the screen labels it "Year +(yearOffset - 1)".
 */
export function projectCommittedCapByYear(rows = [], yearCount = FINANCIALS_PROJECTION_YEARS) {
  const years = Array.from({ length: yearCount }, (_, i) => i + 1);
  return years.map((yr) => {
    const committed = rows.reduce((sum, p) => {
      if (usesScheduledCapPath(p?.contract)) {
        return sum + (calculateContractCapHit(p.contract, { yearOffset: yr - 1 }) ?? 0);
      }
      const rem = Number(p.yearsRemaining ?? 0);
      if (rem < yr) return sum;
      const bonusYears = Math.max(Number(p.yearsTotal ?? 1), 1);
      return sum + Number(p.baseAnnual ?? 0) + (Number(p.signingBonus ?? 0) / bonusYears);
    }, 0);
    return { yearOffset: yr, committed };
  });
}
