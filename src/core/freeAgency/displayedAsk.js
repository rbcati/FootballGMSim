/**
 * displayedAsk.js — the free agent's ask as the Free Agency screen shows it.
 *
 * GET_FREE_AGENTS (the card / offer-form ask) and the pending-offer demand
 * snapshot (offer feedback + weak-offer rejection) both build the ask here, so
 * an offer is judged against exactly the annual / term / bonus the user saw.
 *
 * Pure: callers pass the per-request market inputs.
 *
 * Free agency Days 2–5 (PR G2): the card shows the same price-discovery step
 * (FA_PRICE_DISCOVERY_CURVE in faMarketPricing.js) the AI market ask uses, so
 * the ask on the card that day is the ask the player accepts that day.
 */
import { buildContractProfile, buildDemandFromProfile } from '../contract-market.js';
import { inflateContract } from '../economy.js';
import { getPlayerMoraleSummary } from '../mood/playerMoraleEngine.js';
import { getPlayerAwardSummary } from '../awards/awardEngine.js';
import { computePlayerLeverage, applyNegotiationModifiers } from '../contracts/negotiationModifiers.js';
import { softenFaAsk } from './faMarketPricing.js';

/**
 * @param {object} player
 * @param {object} ctx
 * @param {number} ctx.marketHeat           computeMarketHeat(pos, FA pool members)
 * @param {number} ctx.inflationMult        getSalaryInflationMultiplier(meta.economy)
 * @param {number} ctx.teamSuccess          user team win pct (0..1)
 * @param {object} ctx.franchiseReputation  computeFranchiseReputation(...) for the user team
 * @param {number} ctx.currentSeason
 * @param {number|null} [ctx.faDay]        FA day (faPriceDiscoveryDay(meta)); null outside free agency
 * @returns {{ profile, baseAsk, ask, leverage, moraleSummary, awardSummary }}
 *   `ask` is the displayed ask: { baseAnnual, yearsTotal, signingBonus, ... }.
 */
export function buildDisplayedFreeAgentAsk(player, {
  marketHeat = 1,
  inflationMult = 1,
  teamSuccess = 0.5,
  franchiseReputation = null,
  currentSeason = 0,
  faDay = null,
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
  // Day 1 / outside free agency: unchanged. Days 2–5: annual and bonus scale
  // by the day's price-discovery step (term unchanged).
  return {
    profile,
    baseAsk: softenFaAsk(baseAsk, faDay),
    ask: softenFaAsk(ask, faDay),
    leverage,
    moraleSummary,
    awardSummary,
  };
}

