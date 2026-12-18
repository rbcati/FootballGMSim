/**
 * aiFaEngine.js — Free Agent Bidding Wars V1
 *
 * AI teams compete for the same free agents using the same leverage,
 * morale, holdout, HOF, coaching, and negotiation modifier systems.
 *
 * Design constraints:
 *  - Pure functions only. No side effects.
 *  - No imports from worker, UI, news, morale, holdout, HOF, coaching, or sim engine.
 *  - Receives computed context (adjustedDemand, posture, etc.) as arguments.
 *  - No Math.random — seeded LCG only (same pattern as coachingEngine).
 *  - Fully deterministic: same inputs → same outputs.
 */

import { stableIdCompare } from '../referenceIntegrity.js';
import { classifyDeadlinePosture, DEADLINE_POSTURE } from '../trades/tradeDeadlinePressure.js';
import { isSignableFreeAgent } from './membership.js';
import { checkFaRosterGuard } from './faRosterGuard.js';

// ── Bid factor constants per posture ──────────────────────────────────────────

/**
 * Per-posture thresholds and bid multipliers.
 *   impactThreshold – minimum player.ovr for AI to consider pursuing
 *   bidMultiplier   – amount = adjustedDemand × bidMultiplier
 */
export const AI_POSTURE_BID_FACTORS = Object.freeze({
  contender:    { impactThreshold: 75, bidMultiplier: 1.05 },
  playoff_hunt: { impactThreshold: 70, bidMultiplier: 1.00 },
  middle:       { impactThreshold: 68, bidMultiplier: 0.96 },
  rebuild:      { impactThreshold: 60, bidMultiplier: 0.90 },
  seller:       { impactThreshold: 999, bidMultiplier: 0.85 },
});

// ── Internal helpers ──────────────────────────────────────────────────────────

function safeNum(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

/** Seeded LCG — no Math.random, matches coachingEngine.js pattern */
function makeLCG(seed) {
  let s = ((seed | 0) >>> 0) || 1;
  return {
    next() {
      s = ((1664525 * s + 1013904223) | 0) >>> 0;
      return s / 0x100000000;
    },
  };
}

/** Deterministic unsigned integer hash of multiple values */
function seedHash(...values) {
  let h = 2166136261 >>> 0;
  for (const v of values) {
    const n = Math.abs(Number.isFinite(Number(v)) ? Math.round(Number(v) * 100) : 0);
    h = (((h ^ n) >>> 0) * 16777619) >>> 0;
  }
  return h;
}

// ── Inline scheme-misfit logic (no coaching engine import) ───────────────────
// Mirrors isPositionMisfitForScheme from coachingEngine.js without the import.

const OFFENSIVE_FA_POSITIONS = new Set([
  'QB', 'RB', 'FB', 'HB', 'WR', 'TE',
  'OL', 'OT', 'OG', 'C', 'G', 'T', 'LT', 'RT', 'LG', 'RG',
]);

const DEFENSIVE_FA_POSITIONS = new Set([
  'DL', 'DE', 'DT', 'NT', 'EDGE',
  'LB', 'ILB', 'OLB', 'MLB',
  'CB', 'DB', 'S', 'FS', 'SS',
]);

const FA_SCHEME_FIT_MAP = {
  SPREAD:       new Set(['QB', 'WR', 'TE']),
  WEST_COAST:   new Set(['QB', 'WR', 'TE']),
  VERTICAL:     new Set(['QB', 'WR', 'TE']),
  POWER_RUN:    new Set(['RB', 'FB', 'HB', 'OL', 'OT', 'OG', 'C', 'G', 'T', 'LT', 'RT', 'LG', 'RG']),
  BALANCED:     null,
  BLITZ_HEAVY:  new Set(['DL', 'DE', 'DT', 'NT', 'EDGE', 'LB', 'ILB', 'OLB', 'MLB']),
  COVER_2:      new Set(['CB', 'DB', 'S', 'FS', 'SS']),
  MAN_COVERAGE: new Set(['CB', 'DB', 'S', 'FS', 'SS']),
  HYBRID:       null,
};

const OFFENSIVE_SCHEMES = new Set(['SPREAD', 'WEST_COAST', 'VERTICAL', 'POWER_RUN']);
const DEFENSIVE_SCHEMES = new Set(['BLITZ_HEAVY', 'COVER_2', 'MAN_COVERAGE']);

function isFaSchemeMisfit(position, scheme) {
  if (!position || !scheme) return false;
  const pos = String(position).toUpperCase();
  if (!OFFENSIVE_FA_POSITIONS.has(pos) && !DEFENSIVE_FA_POSITIONS.has(pos)) return false;
  const fitSet = FA_SCHEME_FIT_MAP[scheme];
  if (!fitSet) return false;  // BALANCED / HYBRID — no misfits
  const isOff = OFFENSIVE_FA_POSITIONS.has(pos) && !DEFENSIVE_FA_POSITIONS.has(pos);
  const isDef = DEFENSIVE_FA_POSITIONS.has(pos) && !OFFENSIVE_FA_POSITIONS.has(pos);
  if (OFFENSIVE_SCHEMES.has(scheme) && !isOff) return false;
  if (DEFENSIVE_SCHEMES.has(scheme) && !isDef) return false;
  return !fitSet.has(pos);
}

// ── shouldAITeamPursuePlayer ──────────────────────────────────────────────────

/**
 * Determine whether an AI team should pursue a free agent.
 *
 * @param {object} team           – team data (reads team.id, team.wins, team.losses)
 * @param {object} player         – player data (reads player.ovr, player.age, player.pos)
 * @param {number} adjustedDemand – baseAnnual of the adjusted demand (market price)
 * @param {number} capSpace       – team's effective cap space (after pending reservations)
 * @param {object} context        – { posture, season, week, scheme }
 * @returns {boolean}
 */
export function shouldAITeamPursuePlayer(team, player, adjustedDemand, capSpace, context = {}) {
  const { posture = 'middle' } = context;

  // Sellers never pursue
  if (posture === 'seller') return false;

  // Cap guard: must have 5% buffer over demand
  const demand = safeNum(adjustedDemand);
  const capRequired = demand * 1.05;
  if (safeNum(capSpace) < capRequired) return false;

  return isAIPursuitCandidate(team, player, context);
}

/**
 * Football side of the pursuit decision, with no cap test: posture, OVR
 * threshold, rebuilder age limit and the seeded scheme-misfit roll. The live
 * free-agency bid path (injectAIFaBids) tests cap against the bid it would
 * actually place (see buildAIBidFromAsk), not against the full ask.
 *
 * @param {object} team
 * @param {object} player
 * @param {object} context – { posture, season, week, scheme }
 * @returns {boolean}
 */
export function isAIPursuitCandidate(team, player, context = {}) {
  const { posture = 'middle', season = 0, week = 0, scheme = 'BALANCED' } = context;

  // Sellers never pursue
  if (posture === 'seller') return false;

  // OVR threshold by posture
  const factors = AI_POSTURE_BID_FACTORS[posture] ?? AI_POSTURE_BID_FACTORS.middle;
  const ovr = safeNum(player?.ovr, 0);
  if (ovr < factors.impactThreshold) return false;

  // Rebuilder: only pursues younger players (age <= 27)
  if (posture === 'rebuild') {
    const age = safeNum(player?.age, 30);
    if (age > 27) return false;
  }

  // Scheme misfit: seeded RNG — 30% of the time a misfit blocks pursuit
  if (isFaSchemeMisfit(player?.pos, scheme)) {
    const rng = makeLCG(seedHash(safeNum(player?.id), safeNum(season), safeNum(week), safeNum(team?.id)));
    if (rng.next() >= 0.7) return false;
  }

  return true;
}

// ── computeAIOffer ────────────────────────────────────────────────────────────

/**
 * Compute the AI team's offer amount and years for a free agent.
 *
 * @deprecated Legacy annual-only bid (age-table term, no bonus, 0.85× floor
 * that overrides the 35% clamp). The live free-agency path builds bids with
 * buildAIBidFromAsk instead; this is kept for existing callers and tests.
 *
 * @param {object} team           – team data (reads team.id)
 * @param {object} player         – player data (reads player.age)
 * @param {number} adjustedDemand – baseAnnual of the adjusted demand
 * @param {object} context        – { posture, capSpace }
 * @returns {{ amount: number, years: number, teamId: number }}
 */
export function computeAIOffer(team, player, adjustedDemand, context = {}) {
  const { posture = 'middle', capSpace = 0 } = context;
  const factors = AI_POSTURE_BID_FACTORS[posture] ?? AI_POSTURE_BID_FACTORS.middle;
  const demand = safeNum(adjustedDemand);

  // Base: demand × posture multiplier
  let amount = Math.round(demand * factors.bidMultiplier * 10) / 10;

  // Cap at 35% of capSpace (no team spends > 35% cap on one player)
  const capCeil = Math.round(safeNum(capSpace) * 0.35 * 10) / 10;
  if (capCeil > 0) amount = Math.min(amount, capCeil);

  // Floor: AI never low-balls by more than 15%
  const floor = Math.round(demand * 0.85 * 10) / 10;
  amount = Math.max(amount, floor);

  // Minimum veteran floor
  amount = Math.max(0.75, amount);

  // Years: deterministic from player age
  const age = safeNum(player?.age, 28);
  let years;
  if (age <= 25)       years = 4;
  else if (age <= 29)  years = 3;
  else if (age <= 32)  years = 2;
  else                 years = 1;

  return {
    amount: Math.round(amount * 10) / 10,
    years,
    teamId: Number(team?.id),
  };
}

// ── buildAIBidFromAsk ─────────────────────────────────────────────────────────

/** No AI team commits more than this share of its spendable cap to one player. */
export const AI_BID_CAP_CONCENTRATION = 0.35;

/** League minimum annual salary ($M). */
const AI_BID_MIN_ANNUAL = 0.75;

const round1 = (n) => Math.round(Number(n) * 10) / 10;
const floor1 = (n) => Math.floor(Number(n) * 10 + 1e-9) / 10;

/**
 * Build an AI free-agent bid from the player's ask (PR G2).
 *
 * The bid takes the ask's term, and scales the ask's annual salary AND signing
 * bonus by the posture multiplier, so the bid's total value is the same share
 * of the ask's total value the player judges offers by. A bid whose cap hit
 * exceeds 35% of the team's spendable cap is scaled down to that ceiling; if
 * the scaled bid would fall below the acceptable floor (`floorRatio` of the
 * floor ask's total value) the team skips the player instead of overriding the
 * clamp.
 *
 * @param {object} team
 * @param {object} player
 * @param {object} ask      { baseAnnual, yearsTotal, signingBonus } the bid is built from
 * @param {object} context
 * @param {string} context.posture
 * @param {number} context.spendableCap   cap the team can spend now (after reserves)
 * @param {number} context.floorRatio     share of the floor ask total the bid must reach
 * @param {object} [context.floorAsk]     ask the floor is measured against (defaults to `ask`)
 * @returns {{ skipped: boolean, reason: string|null, amount: number, years: number, signingBonus: number,
 *             capHit: number, totalValue: number, clamped: boolean, teamId: number }}
 */
export function buildAIBidFromAsk(team, player, ask, context = {}) {
  const { posture = 'middle', spendableCap = 0, floorRatio = 0, floorAsk = ask } = context;
  const factors = AI_POSTURE_BID_FACTORS[posture] ?? AI_POSTURE_BID_FACTORS.middle;
  const teamId = Number(team?.id);
  const years = Math.max(1, Math.round(safeNum(ask?.yearsTotal ?? ask?.years, 1)));
  let amount = round1(safeNum(ask?.baseAnnual) * factors.bidMultiplier);
  let signingBonus = round1(safeNum(ask?.signingBonus) * factors.bidMultiplier);
  let clamped = false;

  const capHitOf = () => amount + signingBonus / years;
  const ceiling = Math.max(0, safeNum(spendableCap)) * AI_BID_CAP_CONCENTRATION;
  if (capHitOf() > ceiling + 1e-9) {
    const scale = ceiling > 0 ? ceiling / capHitOf() : 0;
    amount = floor1(amount * scale);
    signingBonus = floor1(signingBonus * scale);
    clamped = true;
  }

  // League minimum salary (a clamp never produces an illegal contract).
  amount = Math.max(AI_BID_MIN_ANNUAL, amount);

  const totalValue = amount * years + signingBonus;
  const floorYears = Math.max(1, safeNum(floorAsk?.yearsTotal ?? floorAsk?.years, 1));
  const floorTotal = safeNum(floorAsk?.baseAnnual) * floorYears + safeNum(floorAsk?.signingBonus);
  const bid = { amount, years, signingBonus, capHit: capHitOf(), totalValue, clamped, teamId };
  if (floorTotal > 0 && totalValue + 1e-9 < floorTotal * safeNum(floorRatio)) {
    return { ...bid, skipped: true, reason: clamped ? 'clamp_below_floor' : 'below_floor' };
  }
  return { ...bid, skipped: false, reason: null };
}

// ── resolvePlayerChoice ───────────────────────────────────────────────────────

/** Bonus for contender preference (in $M) */
const CONTENDER_BONUS_M = 0.5;
/** Bonus for scheme fit (in $M) */
const SCHEME_FIT_BONUS_M = 0.2;

/**
 * Determine the winning offer in a competitive bidding situation.
 *
 * @param {object} player  – player data (reads player.id, player.age)
 * @param {Array}  offers  – [{ amount, years, teamId, isUserTeam, isContender, isSchemeFit }]
 * @param {object} context – { adjustedDemand, season, week }
 * @returns {{ winningOffer: object|null, reason: string }}
 */
export function resolvePlayerChoice(player, offers, context = {}) {
  const { adjustedDemand = 0, season = 0, week = 0 } = context;
  const demand = safeNum(adjustedDemand);

  if (!Array.isArray(offers) || offers.length === 0) {
    return { winningOffer: null, reason: 'No offers submitted' };
  }

  // Score every offer
  const evaluated = offers.map((offer) => {
    const amount = safeNum(offer?.amount);
    const ratio = demand > 0 ? amount / demand : 1;

    let tier;
    if (ratio >= 1.0)         tier = 'acceptable';
    else if (ratio >= 0.9)    tier = 'borderline';
    else                       tier = 'rejected';

    const contenderBonus = offer?.isContender  ? CONTENDER_BONUS_M  : 0;
    const schemeFitBonus = offer?.isSchemeFit  ? SCHEME_FIT_BONUS_M : 0;
    const score          = amount + contenderBonus + schemeFitBonus;

    return { ...offer, tier, score };
  });

  // Only acceptable offers (at or above demand) can win
  const acceptable = evaluated.filter((o) => o.tier === 'acceptable');

  if (acceptable.length === 0) {
    return { winningOffer: null, reason: 'All offers below market — player re-enters market' };
  }

  // Sort by score descending with deterministic tie order so the seeded
  // tiebreaker indexes the same team set in every process.
  acceptable.sort((a, b) => (b.score - a.score) || stableIdCompare(a?.teamId, b?.teamId));

  // Tiebreaker: seeded hash of playerId + season + week (fully deterministic)
  const topScore = acceptable[0].score;
  const tied = acceptable.filter((o) => Math.abs(o.score - topScore) < 0.001);

  let winner;
  if (tied.length === 1) {
    winner = tied[0];
  } else {
    const tieSeed = seedHash(safeNum(player?.id), safeNum(season), safeNum(week));
    const rng = makeLCG(tieSeed);
    winner = tied[Math.floor(rng.next() * tied.length)];
  }

  const reason = winner.isUserTeam
    ? 'Accepted your offer — best value overall'
    : `Signed with team ${winner.teamId} — highest competitive offer`;

  return { winningOffer: winner, reason };
}

// ── getAIFaTargets ────────────────────────────────────────────────────────────

/**
 * For each non-user AI team, identify which free agents to target this day.
 * Performs a coarse pre-filter; fine-grained decisions happen in shouldAITeamPursuePlayer.
 *
 * @param {Array}  allTeams         – all league teams
 * @param {Array}  availablePlayers – current free agent pool
 * @param {object} meta             – league meta: { userTeamId }
 * @param {number} season
 * @param {number} week
 * @param {object} [opts]
 * @param {Map}    [opts.rosterByTeamId] teamId → roster; when given, players the
 *                 team cannot add under the 'offseason' caps / 90-man limit
 *                 (checkFaRosterGuard) are not targeted
 * @returns {Map<number, object[]>} teamId → player[] candidates
 */
export function getAIFaTargets(allTeams, availablePlayers, meta, season = 1, week = 0, { rosterByTeamId = null } = {}) {
  const userTeamId = Number(meta?.userTeamId ?? -1);
  const result = new Map();

  const safeTeams = (Array.isArray(allTeams) ? allTeams : []).slice().sort((a, b) => stableIdCompare(a?.id, b?.id));
  const safeFA = (Array.isArray(availablePlayers) ? availablePlayers : [])
    .filter((player) => isSignableFreeAgent(player))
    .slice()
    .sort((a, b) => stableIdCompare(a?.id, b?.id));

  for (const team of safeTeams) {
    // team.id 0 is a real franchise: only a missing id is skipped. The user
    // team (whatever its id, 0 included) is still excluded.
    if (team?.id == null || Number(team.id) === userTeamId) continue;

    const posture = classifyDeadlinePosture(
      { wins: safeNum(team.wins), losses: safeNum(team.losses), ties: safeNum(team.ties) },
      { numTeams: safeTeams.length },
    );

    // Sellers never pursue free agents
    if (posture === DEADLINE_POSTURE.SELLER) continue;

    const capRoom = safeNum(team.capRoom, 0);
    if (capRoom <= 0) continue;

    const factors = AI_POSTURE_BID_FACTORS[posture] ?? AI_POSTURE_BID_FACTORS.middle;
    const roster = rosterByTeamId instanceof Map ? (rosterByTeamId.get(Number(team.id)) ?? []) : null;

    const targets = safeFA.filter((player) => {
      if (!player?.id) return false;
      // Coarse OVR gate by posture
      if (safeNum(player.ovr, 0) < factors.impactThreshold) return false;
      // Rebuilder: skip veterans
      if (posture === DEADLINE_POSTURE.REBUILD && safeNum(player.age, 30) > 27) return false;
      // Hard 'offseason' position caps and the 90-man limit
      if (roster && !checkFaRosterGuard(roster, player).allowed) return false;
      return true;
    }).sort((a, b) => (safeNum(b?.ovr, 0) - safeNum(a?.ovr, 0)) || stableIdCompare(a?.id, b?.id));

    if (targets.length > 0) {
      result.set(Number(team.id), targets);
    }
  }

  return result;
}
