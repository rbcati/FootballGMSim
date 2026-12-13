/**
 * displayedAsk.js — the free agent's ask as the Free Agency screen shows it.
 *
 * GET_FREE_AGENTS (the card / offer-form ask) and the pending-offer demand
 * snapshot (offer feedback + weak-offer rejection) both build the ask here, so
 * an offer is judged against exactly the annual / term / bonus the user saw.
 *
 * Pure: callers pass the per-request market inputs.
 */
import { buildContractProfile, buildDemandFromProfile } from '../contract-market.js';
import { inflateContract } from '../economy.js';
import { getPlayerMoraleSummary } from '../mood/playerMoraleEngine.js';
import { getPlayerAwardSummary } from '../awards/awardEngine.js';
import { computePlayerLeverage, applyNegotiationModifiers } from '../contracts/negotiationModifiers.js';

/**
 * @param {object} player
 * @param {object} ctx
 * @param {number} ctx.marketHeat           computeMarketHeat(pos, FA pool members)
 * @param {number} ctx.inflationMult        getSalaryInflationMultiplier(meta.economy)
 * @param {number} ctx.teamSuccess          user team win pct (0..1)
 * @param {object} ctx.franchiseReputation  computeFranchiseReputation(...) for the user team
 * @param {number} ctx.currentSeason
 * @returns {{ profile, baseAsk, ask, leverage, moraleSummary, awardSummary }}
 *   `ask` is the displayed ask: { baseAnnual, yearsTotal, signingBonus, ... }.
 */
export function buildDisplayedFreeAgentAsk(player, {
  marketHeat = 1,
  inflationMult = 1,
  teamSuccess = 0.5,
  franchiseReputation = null,
  currentSeason = 0,
} = {}) {
  const profile = buildContractProfile(player);
  const baseAsk = inflateContract(buildDemandFromProfile(player, profile, {
    marketHeat,
    morale: player?.morale ?? 68,
    fit: Number(player?.schemeFit ?? 65),
    teamSuccess,
  }), inflationMult);
  const moraleSummary = getPlayerMoraleSummary(player);
  const awardSummary = getPlayerAwardSummary(player);
  const leverage = computePlayerLeverage(player, { moraleSummary, awardSummary, currentSeason });
  const ask = applyNegotiationModifiers(baseAsk, leverage, franchiseReputation);
  return { profile, baseAsk, ask, leverage, moraleSummary, awardSummary };
}

