/**
 * The one dead-cap booking for a player who leaves a team with signing-bonus
 * money still on the books: releases, user trades, AI trades and retirements
 * all go through accrueReleaseDeadCap.
 */

import { cache } from '../../db/cache.js';
import { Constants } from '../constants.js';
import { getContractSchedule } from './contractYears.js';

/**
 * Accrue dead cap onto a team when it parts with a player who still has
 * prorated signing-bonus money on the books. Shared by the release, trade and
 * retirement paths so the cap accounting stays identical. Post-June-1 splits
 * the acceleration between the current year and next year; otherwise the full
 * remaining proration hits the current year. Returns the total dead cap added.
 */
export function accrueReleaseDeadCap(teamId, contract, meta) {
  const team = cache.getTeam(teamId);
  if (!team || !contract) return 0;

  // A rookie-scale bonus is prorated over bonusProrationYears; only the
  // years left in that window accelerate. Every other contract: unchanged.
  const schedule = getContractSchedule(contract);
  const scheduled = schedule.status === 'scheduled';
  const yearsRemaining = scheduled
    ? Math.max(schedule.bonusProrationYears - schedule.index, 0)
    : Math.max(contract.years ?? 1, 1);
  const yearsTotal     = scheduled ? schedule.bonusProrationYears : Math.max(contract.yearsTotal ?? yearsRemaining, 1);
  const totalBonus     = contract.signingBonus ?? 0;
  const annualBonus    = totalBonus / yearsTotal;
  if (annualBonus <= 0 || yearsRemaining <= 0) return 0;

  const isPostJune1 = Constants.SALARY_CAP.POST_JUNE1_PHASES.includes(meta?.phase);

  if (isPostJune1 && yearsRemaining > 1) {
    const currentYearDead = annualBonus;
    const futureYearsDead = annualBonus * (yearsRemaining - 1);
    if (currentYearDead > 0) cache.updateTeam(teamId, { deadCap: (team.deadCap ?? 0) + currentYearDead });
    if (futureYearsDead > 0) {
      const freshTeam = cache.getTeam(teamId);
      cache.updateTeam(teamId, { deadMoneyNextYear: (freshTeam.deadMoneyNextYear ?? 0) + futureYearsDead });
    }
    return currentYearDead + futureYearsDead;
  }

  const deadMoney = annualBonus * yearsRemaining;
  if (deadMoney > 0) cache.updateTeam(teamId, { deadCap: (team.deadCap ?? 0) + deadMoney });
  return deadMoney;
}
