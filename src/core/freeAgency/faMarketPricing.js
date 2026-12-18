/**
 * faMarketPricing.js — the one AI market ask used during free agency (PR G2).
 *
 * Every AI-side free-agency price reads the same numbers from here:
 *   - buildFaDecisionAsk : the ask a free agent judges offers against
 *     (AiLogic.evaluateOffers, the in-season evaluatePlayerOfferDecision) and
 *     the ask AI bids are built from (injectAIFaBids).
 *   - FA_PRICE_DISCOVERY_CURVE : the Day 1–5 softening. displayedAsk.js applies
 *     the same factor, so the card ask and the accepted ask move together.
 *   - faWeakFloorRatio : the share of the ask total below which a best offer is
 *     "clearly weak" and the player holds out. AI bids are built at or above it.
 *
 * Pure: no cache, no RNG. Callers pass the free-agent pool and the FA day.
 */
import { buildContractProfile, buildDemandFromProfile, computeMarketHeat } from '../contract-market.js';

/** Share of the undiscounted (Day-1 formula) ask accepted on FA Day 1..5. */
export const FA_PRICE_DISCOVERY_CURVE = Object.freeze([1.0, 0.94, 0.88, 0.82, 0.75]);

/** Last FA day the curve has a step for; later days keep the final step. */
export const FA_PRICE_DISCOVERY_DAYS = FA_PRICE_DISCOVERY_CURVE.length;

const round1 = (n) => Math.round(Number(n) * 10) / 10;
const safeNum = (v, fallback = 0) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
};

/**
 * Softening factor for an FA day. Day 1 (and any non-FA call, `null`) is 1.00.
 * @param {number|null} day
 */
export function faAskSofteningFactor(day) {
  if (day == null) return 1;
  const d = Math.floor(Number(day));
  if (!Number.isFinite(d) || d <= 1) return 1;
  return FA_PRICE_DISCOVERY_CURVE[Math.min(d, FA_PRICE_DISCOVERY_DAYS) - 1];
}

/**
 * The FA day prices are softened for: meta.freeAgencyState.day while the league
 * is in the free_agency phase, otherwise null (no softening).
 */
export function faPriceDiscoveryDay(meta) {
  if (String(meta?.phase ?? '') !== 'free_agency') return null;
  const day = Number(meta?.freeAgencyState?.day ?? 1);
  return Number.isFinite(day) ? day : 1;
}

/**
 * Apply the day's softening to an ask: annual salary and signing bonus scale by
 * the factor (rounded to $0.1M, the ask's own precision); the term is kept.
 */
export function softenFaAsk(ask, day) {
  const factor = faAskSofteningFactor(day);
  if (!ask || factor === 1) return ask;
  return {
    ...ask,
    baseAnnual: round1(safeNum(ask.baseAnnual) * factor),
    signingBonus: round1(safeNum(ask.signingBonus) * factor),
  };
}

/** Total value of a contract or ask: annual × years + signing bonus. */
export function faContractTotal(contract = {}) {
  const years = Math.max(1, safeNum(contract?.yearsTotal ?? contract?.years, 1));
  return safeNum(contract?.baseAnnual) * years + safeNum(contract?.signingBonus);
}

/**
 * Share of the day's ask total a best offer must reach to not be "clearly
 * weak" (evaluateOffers). Day 1: 0.7392, Day 2: 0.6804, Day 3+: 0.6216.
 */
export function faWeakFloorRatio(day = 1) {
  const waitCycles = Math.max(0, safeNum(day, 1) - 1);
  const coolingDrop = Math.min(0.14, waitCycles * 0.07);
  return Math.max(0.7, 0.88 - coolingDrop) * 0.84;
}

/**
 * The AI market ask for a free agent on an FA day.
 *
 * @param {object} player
 * @param {object} [opts]
 * @param {Array}  [opts.pool]  free-agent pool for market heat (filtered to the player's position)
 * @param {number|null} [opts.day]  FA day for the softening curve; null = no softening
 * @returns {{ ask: object, baseAsk: object, profile: object, marketHeat: number, askTotal: number, softening: number }}
 */
export function buildFaDecisionAsk(player, { pool = [], day = null } = {}) {
  const marketHeat = computeMarketHeat(player?.pos, Array.isArray(pool) ? pool : []);
  const profile = buildContractProfile(player);
  const baseAsk = buildDemandFromProfile(player, profile, {
    marketHeat,
    morale: player?.morale ?? 68,
    fit: 65,
    teamSuccess: 0.5,
  });
  const ask = softenFaAsk(baseAsk, day);
  return {
    ask,
    baseAsk,
    profile,
    marketHeat,
    askTotal: faContractTotal(ask),
    softening: faAskSofteningFactor(day),
  };
}
