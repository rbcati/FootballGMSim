/**
 * trade-logic.js
 *
 * AI-to-AI Trade Engine (Phase 22).
 *
 * Architecture:
 *  1. Asset Valuation  — every player gets a "Value Score":
 *       (OVR * 1.5) + (POT * 0.5) - (Age * 2)
 *  2. Need Detection   — a team has a "need" at a position if its starter
 *       OVR is below 75 or a starter slot is empty.
 *  3. Surplus Detection — a team has a "surplus" at a position when it has
 *       more depth than required AND the surplus player is valuable (≥ 70 OVR).
 *  4. Matching         — scan pairs of AI teams; if Team A's surplus covers
 *       Team B's need AND Team B's surplus covers Team A's need, AND the
 *       trade values are within ±10%, execute the deal.
 *  5. News logging     — every trade fires a TRANSACTION news item:
 *       "Trade: [Team A] acquires [Player X] from [Team B] for [Player Y]."
 *
 * Guardrails:
 *  - User team is NEVER involved (that's the user-facing Trade Center).
 *  - Max 2 trades execute per week to keep the News Feed readable.
 *  - Only runs during the regular season (phase === 'regular').
 *  - A player must have OVR ≥ 70 to be traded (no junk trades).
 */

import { cache }        from '../db/cache.js';
import { Transactions } from '../db/index.js';
import { contractRemainingYears, getContractSchedule } from './contracts/contractYears.js';
import { accrueReleaseDeadCap } from './contracts/releaseDeadCap.js';
import { getPlayerCapHit } from './teamValidation.js';
import { normalizeLeagueEconomy } from './economy.js';
import { normalizeLeagueSettings } from './leagueSettings.js';
import AiLogic          from './ai-logic.js';
import NewsEngine       from './news-engine.js';
import { Constants }    from './constants.js';
import { Utils as U }   from './utils.js';
import { buildAiTeamStrategy } from './aiTeamStrategy.js';
import { getAssetValue } from './trades/assetValuation.js';
import { buildPickTradabilityContext, filterTradablePicks, resolvePickSeason } from './draft/pickTradability.js';
import {
  adjustTradeValueForMarketRealism,
  buildTradeRealismReasonTags,
  evaluateTradeActionRealism,
} from './marketRealismModel.js';
import {
  TEAM_STRATEGIC_POSTURE,
  classifyTeamStrategicPosture,
  applyStrategicValuationModifiers,
} from './trades/teamStrategicDirection.js';
import {
  classifyDeadlinePosture,
  getTradeDeadlinePressure,
  applyDeadlinePressureModifiers,
} from './trades/tradeDeadlinePressure.js';
import { getTradeWindowSnapshot } from './tradeWindow.js';
import {
  calculateTeamDepthDeficiencies,
  applyPositionalNeedModifiers,
} from './trades/tradePositionalNeeds.js';
import { getActiveCapHit } from './contracts/contractObligations.js';
import { applyContractCapBurdenModifiers } from './trades/tradeFinancialModifiers.js';
import { computeTradeValueModifier } from './trades/tradeRequestEngine.js';

// ── Constants ─────────────────────────────────────────────────────────────────

/** Starter counts per position (mirrors LEAGUE_GEN_CONFIG.STARTERS_COUNT). */
const STARTERS = {
  QB: 1, RB: 2, WR: 3, TE: 1, OL: 5,
  DL: 4, LB: 3, CB: 2, S: 2, K: 1, P: 1,
};

/** Positions considered for trade matching (skip K/P — too specialised). */
const TRADEABLE_POSITIONS = ['QB', 'RB', 'WR', 'TE', 'OL', 'DL', 'LB', 'CB', 'S'];

/** OVR below which a starting slot is considered a "need". */
const STARTER_NEED_THRESHOLD = 75;

/** Minimum OVR a player must have to be included in a trade. */
const MIN_TRADE_OVR = 70;

/** Max trades executed per week (keeps the News Feed manageable). */
const MAX_TRADES_PER_WEEK = 2;

/** Value ratio tolerance (±10 % of fair value). */
const VALUE_TOLERANCE = 0.10;

/** CPU vs CPU uniform swaps avoid quarterbacks (validation + narrative safety). */
export function shouldBlockCpuUniformPlayerSwap(playerA, playerB) {
  return String(playerA?.pos ?? '') === 'QB' || String(playerB?.pos ?? '') === 'QB';
}

// ── Asset Valuation ───────────────────────────────────────────────────────────

/**
 * Calculate a player's trade value score.
 *
 * Formula: ((OVR × 1.5 + POT × 0.5) × posMult) − agePenalty − contractPenalty
 *
 * Improvements over the original (OVR*1.5 + POT*0.5 - Age*2):
 *  - Position multiplier: QBs worth more than Ks at the same OVR
 *  - Exponential age penalty: steep for 32+ (was linear)
 *  - Contract penalty: expensive contracts reduce trade value
 *
 * @param {object} player  – player object from cache
 * @returns {number}
 */
export function calculatePlayerValue(player) {
  if (!player) return 0;
  // Single asset-valuation authority. Previously this function produced values
  // on a ~180 scale while picks (getPickMarketValue) used a ~950 scale, so any
  // consumer mixing the two valued a R1 pick at ~5× an elite player. Routing
  // through getAssetValue puts players and picks on the SAME scale. The strong
  // contract penalty now lives inside getAssetValue.
  const baseValue = adjustTradeValueForMarketRealism(player, getAssetValue(player));

  // Apply trade request modifier outside the ±25% negotiationModifiers cap.
  // Stonewall/block penalty makes the player cheaper for acquiring teams.
  const trMod = computeTradeValueModifier(player);
  if (trMod && trMod.modifier !== 0) {
    return Math.max(0, baseValue * (1 + trMod.modifier));
  }
  return baseValue;
}

// ── Roster Analysis ───────────────────────────────────────────────────────────

/** Group a team's players by position, sorted OVR descending. */
function rosterByPosition(teamId) {
  const byPos = {};
  for (const p of cache.getPlayersByTeam(teamId)) {
    if (!byPos[p.pos]) byPos[p.pos] = [];
    byPos[p.pos].push(p);
  }
  for (const pos of Object.keys(byPos)) {
    byPos[pos].sort((a, b) => (b.ovr ?? 0) - (a.ovr ?? 0));
  }
  return byPos;
}

/**
 * Return an array of { pos, player, value } objects for every player that is
 * a "surplus" — i.e. they sit beyond the required starter count at a position
 * that already has a solid starter (OVR ≥ STARTER_NEED_THRESHOLD).
 */
function getSurplusPlayers(teamId) {
  const byPos = rosterByPosition(teamId);
  const surpluses = [];

  for (const pos of TRADEABLE_POSITIONS) {
    const players     = byPos[pos] ?? [];
    const starterCount = STARTERS[pos] ?? 1;

    // The top starter must be solid enough that the team can afford to trade depth.
    const topStarter = players[0];
    if (!topStarter || (topStarter.ovr ?? 0) < STARTER_NEED_THRESHOLD) continue;

    // Depth players beyond the required starters are trade candidates.
    const depth = players.slice(starterCount);
    for (const p of depth) {
      if ((p.ovr ?? 0) < MIN_TRADE_OVR) continue;  // don't trade scrubs
      surpluses.push({ pos, player: p, value: calculatePlayerValue(p) });
    }
  }

  return surpluses;
}

/**
 * Return an array of { pos, urgency } objects for positions where the team
 * is weak.  Higher urgency = more desperate need.
 */
function getTeamNeeds(teamId) {
  const byPos = rosterByPosition(teamId);
  const needs = [];

  for (const pos of TRADEABLE_POSITIONS) {
    const players     = byPos[pos] ?? [];
    const starterCount = STARTERS[pos] ?? 1;

    // Count filled starter slots
    const filledStarters = players.slice(0, starterCount);
    const missing = starterCount - filledStarters.length;

    if (missing > 0) {
      // Empty starter slot — highest urgency
      needs.push({ pos, urgency: 20 + missing * 10 });
      continue;
    }

    // All starter slots filled — check if quality is below threshold
    const avgOvr = filledStarters.reduce((s, p) => s + (p.ovr ?? 0), 0) / filledStarters.length;
    if (avgOvr < STARTER_NEED_THRESHOLD) {
      needs.push({ pos, urgency: Math.round(STARTER_NEED_THRESHOLD - avgOvr) });
    }
  }

  return needs.sort((a, b) => b.urgency - a.urgency);
}

// ── Trade Execution ───────────────────────────────────────────────────────────

/**
 * Execute a 1-for-1 player swap between two AI teams and log the news.
 *
 * @param {number} teamAId   – team trading playerA away
 * @param {object} playerA   – player from Team A going to Team B
 * @param {number} teamBId   – team trading playerB away
 * @param {object} playerB   – player from Team B going to Team A
 */
async function executeTrade(teamAId, playerA, teamBId, playerB) {
  const meta  = cache.getMeta();
  const teamA = cache.getTeam(teamAId);
  const teamB = cache.getTeam(teamBId);
  if (!teamA || !teamB) return;

  // Trading a player away accelerates his unamortized signing bonus onto the
  // team that sends him, so book it before he moves.
  accrueReleaseDeadCap(teamAId, playerA.contract, meta);
  accrueReleaseDeadCap(teamBId, playerB.contract, meta);

  // Swap team assignments in the cache.
  cache.updatePlayer(playerA.id, { teamId: teamBId });
  cache.updatePlayer(playerB.id, { teamId: teamAId });
  AiLogic.updateTeamCap(teamAId);
  AiLogic.updateTeamCap(teamBId);

  // Record transactions (one entry per team).
  const txBase = {
    type:     'TRADE',
    seasonId: meta.currentSeasonId,
    week:     meta.currentWeek,
  };
  await Transactions.add({
    ...txBase,
    teamId:  teamAId,
    details: { playerId: playerA.id, direction: 'sent',     toTeam:   teamBId, receivedPlayerId: playerB.id },
  });
  await Transactions.add({
    ...txBase,
    teamId:  teamBId,
    details: { playerId: playerB.id, direction: 'sent',     toTeam:   teamAId, receivedPlayerId: playerA.id },
  });

  // News item: "Trade: [Team A] acquires [Player X] from [Team B] for [Player Y]."
  const text =
    `Trade: ${teamA.abbr} acquires ${playerB.pos} ${playerB.name} ` +
    `from ${teamB.abbr} for ${playerA.pos} ${playerA.name}.`;

  await NewsEngine.logNews('TRANSACTION', text, null, {
    tradeTeamA:       teamAId,
    tradeTeamB:       teamBId,
    tradePlayerSent:  playerA.id,
    tradePlayerRcvd:  playerB.id,
  });
}

// ── Hard-Cap Guard ────────────────────────────────────────────────────────────
//
// The weekly pre-advance legality gate (worker runLegalityValidation →
// validateLeagueTeamLegality) blocks advancing while ANY team's
//   Σ getPlayerCapHit(roster) + team.deadCap  >  salaryCap
// so an AI-to-AI swap that pushes a team over the cap deadlocks the save.
// These helpers reproduce that accounting exactly so runAIToAITrades can
// refuse such a swap before anything is mutated.

/** Conservative float tolerance ($1, in $M): a swap must clear the cap by it. */
const AI_TRADE_CAP_EPSILON = 1e-6;

/**
 * The hard cap the legality gate enforces: worker getLeagueSetting('salaryCap')
 * reads getSafeMeta(), which overrides settings.salaryCap with the normalized
 * economy's currentSalaryCap before normalizeLeagueSettings clamps it.
 */
export function resolveAiTradeHardCap(meta = {}) {
  const economy = normalizeLeagueEconomy(meta?.economy ?? {}, { year: meta?.year });
  const settings = normalizeLeagueSettings({
    ...(meta?.settings ?? {}),
    salaryCap: economy.currentSalaryCap,
  });
  const cap = Number(settings?.salaryCap);
  return Number.isFinite(cap) ? cap : Constants.SALARY_CAP.HARD_CAP;
}

/**
 * Current-year dead cap charged to the team that trades this player away.
 * Mirrors worker accrueReleaseDeadCap (shared by the release and user-trade
 * paths): the unamortized signing-bonus proration accelerates; post-June-1
 * phases (incl. 'regular') charge one year's proration now and defer the rest
 * to deadMoneyNextYear, otherwise every remaining year lands now. Only the
 * current-year share counts toward team.deadCap, which is what the gate reads.
 */
export function getTradeDeadCapThisYear(player, phase) {
  const contract = player?.contract;
  if (!contract || typeof contract !== 'object') return 0;
  const schedule = getContractSchedule(contract);
  const scheduled = schedule.status === 'scheduled';
  const yearsRemaining = scheduled
    ? Math.max(schedule.bonusProrationYears - schedule.index, 0)
    : Math.max(contract.years ?? 1, 1);
  const yearsTotal = scheduled
    ? schedule.bonusProrationYears
    : Math.max(contract.yearsTotal ?? yearsRemaining, 1);
  const annualBonus = Number(contract.signingBonus ?? 0) / yearsTotal;
  if (!Number.isFinite(annualBonus) || annualBonus <= 0 || !(yearsRemaining > 0)) return 0;
  const isPostJune1 = Constants.SALARY_CAP.POST_JUNE1_PHASES.includes(phase);
  return isPostJune1 && yearsRemaining > 1 ? annualBonus : annualBonus * yearsRemaining;
}

/** Cap used exactly as validateLeagueTeamLegality computes it. */
export function computeLegalityCapUsed(team, roster = []) {
  const payroll = roster.reduce(
    (sum, p) => (p?.status === 'free_agent' ? sum : sum + getPlayerCapHit(p)),
    0,
  );
  return payroll + Number(team?.deadCap ?? 0);
}

function projectSwapSide({ team, roster, outgoing, incoming, hardCap, phase }) {
  const outgoingKey = String(outgoing?.id);
  const capBefore = computeLegalityCapUsed(team, roster);
  const deadCapAcceleration = getTradeDeadCapThisYear(outgoing, phase);
  const postRoster = [...roster.filter((p) => String(p?.id) !== outgoingKey), incoming];
  const capAfter = computeLegalityCapUsed(
    { deadCap: Number(team?.deadCap ?? 0) + deadCapAcceleration },
    postRoster,
  );
  const overBefore = capBefore > hardCap;
  // A team at/under the cap must stay under it; a team somehow already over
  // may only trade if the swap does not deepen its overage.
  const ok = overBefore
    ? capAfter <= capBefore
    : capAfter <= hardCap - AI_TRADE_CAP_EPSILON;
  return {
    teamId: team?.id ?? null,
    capBefore,
    capAfter,
    outgoingCapHit: getPlayerCapHit(outgoing),
    incomingCapHit: getPlayerCapHit(incoming),
    deadCapAcceleration,
    overBefore,
    ok,
  };
}

/**
 * Exact post-trade hard-cap check for a 1-for-1 AI swap, for BOTH teams:
 *   capAfter = Σ capHit(roster − outgoing + incoming) + team.deadCap + deadCapThisYear(outgoing)
 * Pure: reads its inputs only and mutates nothing.
 */
export function evaluateAiTradeCapLegality({
  teamA, rosterA = [], playerFromA,
  teamB, rosterB = [], playerFromB,
  hardCap, phase,
}) {
  const cap = Number(hardCap);
  const sideA = projectSwapSide({ team: teamA, roster: rosterA, outgoing: playerFromA, incoming: playerFromB, hardCap: cap, phase });
  const sideB = projectSwapSide({ team: teamB, roster: rosterB, outgoing: playerFromB, incoming: playerFromA, hardCap: cap, phase });
  return { ok: Number.isFinite(cap) && sideA.ok && sideB.ok, hardCap: cap, teamA: sideA, teamB: sideB };
}

// ── Main Entry Point ──────────────────────────────────────────────────────────

/**
 * Scan all AI teams for mutually beneficial 1-for-1 trades and execute up to
 * MAX_TRADES_PER_WEEK deals.  Called from handleAdvanceWeek in worker.js.
 *
 * Design notes:
 *  - Only runs during the regular season.
 *  - User team is never touched.
 *  - Trades are only executed when values are within ±VALUE_TOLERANCE.
 *  - Team order is randomised each week so all teams get equal opportunities.
 */
export async function runAIToAITrades() {
  const meta = cache.getMeta();
  if (!meta || meta.phase !== 'regular') return;

  const userTeamId  = meta.userTeamId;
  const allTeams    = cache.getAllTeams().filter(t => t.id !== userTeamId);
  const hardCap     = resolveAiTradeHardCap(meta);

  // Randomise order so the same teams don't always trade first.
  const shuffled = U.shuffle([...allTeams]);

  // Compute league-wide deadline pressure once per weekly run.
  const tradeWindow = getTradeWindowSnapshot({
    week: meta?.currentWeek ?? meta?.week,
    phase: meta?.phase,
    settings: meta?.settings,
  });

  // Build surplus/need/strategy/posture/depth maps upfront — avoids repeated roster scans.
  const surplusMap = {};
  const needsMap   = {};
  const rosterMap = {};
  const strategyMap = {};
  const postureMap = {};
  const deadlinePostureMap = {};
  const deadlinePressureMap = {};
  const depthNeedsMap = {};
  for (const team of shuffled) {
    const roster = cache.getPlayersByTeam(team.id);
    rosterMap[team.id] = roster;
    strategyMap[team.id] = buildAiTeamStrategy({
      team,
      roster,
      league: { year: meta?.year, phase: meta?.phase },
      phase: meta?.phase,
      year: meta?.year,
    });
    postureMap[team.id] = classifyTeamStrategicPosture(
      { ...team, roster },
      { currentSeason: meta?.year, phase: meta?.phase },
      { minGamesForClassification: 7 },
    );
    const dlPosture = classifyDeadlinePosture(
      { ...team, roster },
      { currentSeason: meta?.year },
    );
    deadlinePostureMap[team.id] = dlPosture;
    deadlinePressureMap[team.id] = getTradeDeadlinePressure({
      currentWeek:  tradeWindow.currentWeek,
      deadlineWeek: tradeWindow.deadlineWeek,
      teamPosture:  dlPosture,
    });
    depthNeedsMap[team.id] = calculateTeamDepthDeficiencies(roster);
    surplusMap[team.id] = getSurplusPlayers(team.id);
    needsMap[team.id]   = getTeamNeeds(team.id);
  }

  let tradesExecuted = 0;
  // Track which teams already traded this week to prevent double-dipping.
  const tradedTeams = new Set();

  for (let i = 0; i < shuffled.length && tradesExecuted < MAX_TRADES_PER_WEEK; i++) {
    const teamA = shuffled[i];
    if (tradedTeams.has(teamA.id)) continue;

    const teamANeeds   = needsMap[teamA.id];
    const teamASurplus = surplusMap[teamA.id];
    if (teamANeeds.length === 0 || teamASurplus.length === 0) continue;

    const topNeed = teamANeeds[0]; // highest-priority need for Team A

    for (let j = i + 1; j < shuffled.length && tradesExecuted < MAX_TRADES_PER_WEEK; j++) {
      const teamB = shuffled[j];
      if (tradedTeams.has(teamB.id)) continue;

      const teamBSurplus = surplusMap[teamB.id];
      const teamBNeeds   = needsMap[teamB.id];

      // Does Team B have a surplus player at the position Team A needs?
      const bCanGive = teamBSurplus.filter(s => s.pos === topNeed.pos);
      if (bCanGive.length === 0) continue;

      // Does Team A have a surplus at a position Team B needs?
      const teamBTopNeed = teamBNeeds[0];
      if (!teamBTopNeed) continue;

      const aCanGive = teamASurplus.filter(s => s.pos === teamBTopNeed.pos);
      if (aCanGive.length === 0) continue;

      // Pick the best available candidates from each side.
      const playerFromB = bCanGive[0].player;
      const playerFromA = aCanGive[0].player;

      const valueA = calculatePlayerValue(playerFromA);
      const valueB = calculatePlayerValue(playerFromB);

      // Both players must have positive value (sanity check).
      if (valueA <= 0 || valueB <= 0) continue;

      const realismForTeamA = evaluateTradeActionRealism({
        acquiringTeam: teamA,
        acquiringRoster: rosterMap[teamA.id] ?? [],
        acquiringStrategy: strategyMap[teamA.id] ?? {},
        player: playerFromB,
        positionalNeed: 1 + Number(topNeed?.urgency ?? 0) / 50,
      });
      const realismForTeamB = evaluateTradeActionRealism({
        acquiringTeam: teamB,
        acquiringRoster: rosterMap[teamB.id] ?? [],
        acquiringStrategy: strategyMap[teamB.id] ?? {},
        player: playerFromA,
        positionalNeed: 1 + Number(teamBTopNeed?.urgency ?? 0) / 50,
      });
      if (realismForTeamA.shouldAvoid || realismForTeamB.shouldAvoid) continue;

      const directionlessVeteranSwap = Number(playerFromA?.age ?? 27) >= 30
        && Number(playerFromB?.age ?? 27) >= 30
        && (realismForTeamA.capRisk >= 55 || realismForTeamB.capRisk >= 55)
        && !realismForTeamA.flags.includes('contender_rental')
        && !realismForTeamB.flags.includes('contender_rental');
      if (directionlessVeteranSwap) continue;

      // Apply strategic posture and positional need modifiers from each receiving team's perspective.
      const teamAPosture = postureMap[teamA.id] ?? TEAM_STRATEGIC_POSTURE.NEUTRAL;
      const teamBPosture = postureMap[teamB.id] ?? TEAM_STRATEGIC_POSTURE.NEUTRAL;
      const assetFromB = { assetType: 'player', ...playerFromB };
      const assetFromA = { assetType: 'player', ...playerFromA };

      let teamAContextualValue = applyStrategicValuationModifiers(assetFromB, valueB, teamAPosture);
      teamAContextualValue = applyPositionalNeedModifiers(
        assetFromB, teamAContextualValue, depthNeedsMap[teamA.id] ?? {}, teamAPosture,
      );

      let teamBContextualValue = applyStrategicValuationModifiers(assetFromA, valueA, teamBPosture);
      teamBContextualValue = applyPositionalNeedModifiers(
        assetFromA, teamBContextualValue, depthNeedsMap[teamB.id] ?? {}, teamBPosture,
      );

      // Cap burden: effective cap room accounts for the salary freed by the outgoing player.
      // In a 1-for-1 swap each team releases one contract while absorbing another, so
      // the net cap headroom for receiving is current room + outgoing player's cap hit.
      const outgoingCapHitA = getActiveCapHit(playerFromA);
      const outgoingCapHitB = getActiveCapHit(playerFromB);
      const effectiveCapRoomA = Number(teamA?.capRoom ?? 0) + outgoingCapHitA;
      const effectiveCapRoomB = Number(teamB?.capRoom ?? 0) + outgoingCapHitB;

      teamAContextualValue = applyContractCapBurdenModifiers(
        assetFromB, teamAContextualValue, effectiveCapRoomA, teamAPosture,
      );
      teamBContextualValue = applyContractCapBurdenModifiers(
        assetFromA, teamBContextualValue, effectiveCapRoomB, teamBPosture,
      );

      // Deadline pressure — biases contextual value for buyers/sellers.
      // Applied after cap/strategic modifiers but before fairness check.
      // Clamps are inside applyDeadlinePressureModifiers; fairness guard still runs.
      const pressureA = deadlinePressureMap[teamA.id];
      const pressureB = deadlinePressureMap[teamB.id];
      if (pressureA?.active) {
        teamAContextualValue = applyDeadlinePressureModifiers(
          assetFromB, teamAContextualValue, deadlinePostureMap[teamA.id], pressureA,
        );
      }
      if (pressureB?.active) {
        teamBContextualValue = applyDeadlinePressureModifiers(
          assetFromA, teamBContextualValue, deadlinePostureMap[teamB.id], pressureB,
        );
      }

      // Check trade fairness: values must be within ±VALUE_TOLERANCE after team-fit realism.
      const teamAIncomingValue = teamAContextualValue * (0.72 + realismForTeamA.fitScore / 100);
      const teamBIncomingValue = teamBContextualValue * (0.72 + realismForTeamB.fitScore / 100);
      const ratio = teamAIncomingValue / teamBIncomingValue;
      if (ratio < (1 - VALUE_TOLERANCE) || ratio > (1 + VALUE_TOLERANCE)) continue;

      if (shouldBlockCpuUniformPlayerSwap(playerFromA, playerFromB)) continue;

      // Hard-cap guard: skip any swap that would leave either team over the cap
      // the pre-advance legality gate enforces (incl. outgoing bonus dead cap).
      // Rosters/teams are read fresh so earlier trades this run are reflected.
      const capCheck = evaluateAiTradeCapLegality({
        teamA: cache.getTeam(teamA.id) ?? teamA,
        rosterA: cache.getPlayersByTeam(teamA.id),
        playerFromA,
        teamB: cache.getTeam(teamB.id) ?? teamB,
        rosterB: cache.getPlayersByTeam(teamB.id),
        playerFromB,
        hardCap,
        phase: meta.phase,
      });
      if (!capCheck.ok) continue;

      // Trade is fair and cap-legal — execute it.
      await executeTrade(teamA.id, playerFromA, teamB.id, playerFromB);
      tradedTeams.add(teamA.id);
      tradedTeams.add(teamB.id);
      tradesExecuted++;
      break; // move to the next outer team
    }
  }
}

function safeWinPct(team) {
  const wins = Number(team?.wins ?? 0);
  const losses = Number(team?.losses ?? 0);
  const ties = Number(team?.ties ?? 0);
  const games = wins + losses + ties;
  if (games <= 0) return 0.5;
  return (wins + ties * 0.5) / games;
}

export function classifyTeamDirection(team, week = 1) {
  const hasStableTeamId = Number.isFinite(Number(team?.id));
  if (hasStableTeamId) {
    const roster = cache.getPlayersByTeam(team?.id);
    if (Array.isArray(roster) && roster.length > 0) {
      const strategy = buildAiTeamStrategy({
        team,
        roster,
        league: { year: cache.getMeta()?.year, phase: cache.getMeta()?.phase },
        phase: cache.getMeta()?.phase,
        year: cache.getMeta()?.year,
      });
      const archetype = strategy?.archetype;
      if (archetype === 'contender') return 'contender';
      if (archetype === 'playoff_hunt') return 'balanced';
      if (archetype === 'middle') return 'balanced';
      if (archetype === 'retool') return 'retool';
      if (archetype === 'rebuild') return 'rebuilding';
      if (archetype === 'development') return 'desperate';
    }
  }
  const winPct = safeWinPct(team);
  if (week <= 4) return winPct >= 0.7 ? 'contender' : winPct <= 0.3 ? 'retool' : 'balanced';
  if (winPct >= 0.62) return 'contender';
  if (winPct <= 0.35) return 'rebuilding';
  if (winPct <= 0.45) return 'desperate';
  return 'balanced';
}

export function getPickMarketValue(pick, currentSeason = null) {
  // Picks and players now share one scale via getAssetValue.
  return getAssetValue(pick, null, { currentSeason });
}

function pickLabel(pick) {
  if (!pick) return 'Future pick';
  const season = Number(pick?.season ?? pick?.year ?? 0);
  const suffix = season > 0 ? `${season} ` : '';
  return `${suffix}R${pick?.round ?? '?'}`;
}

function playerSnapshot(player) {
  if (!player) return null;
  return {
    id: player.id,
    name: player.name,
    pos: player.pos,
    ovr: player.ovr,
    age: player.age,
    contract: {
      baseAnnual: Number(player?.contract?.baseAnnual ?? player?.baseAnnual ?? 0),
      signingBonus: Number(player?.contract?.signingBonus ?? player?.signingBonus ?? 0),
      yearsTotal: Number(player?.contract?.yearsTotal ?? player?.yearsTotal ?? 1),
      // Remaining years travel with the snapshot so trade records never fall
      // back to the deal's original length (D14).
      years: contractRemainingYears(player?.contract),
      yearsRemaining: contractRemainingYears(player?.contract),
    },
  };
}

function pickSnapshot(pick, teamsById = new Map()) {
  if (!pick) return null;
  const originalOwner = Number(pick?.originalOwner ?? pick?.sourceTeamId ?? pick?.teamId ?? NaN);
  const currentOwner = Number(pick?.currentOwner ?? NaN);
  return {
    id: pick.id,
    round: pick.round,
    season: pick.season ?? pick.year,
    originalOwner: Number.isFinite(originalOwner) ? originalOwner : null,
    currentOwner: Number.isFinite(currentOwner) ? currentOwner : null,
    originalOwnerAbbr: Number.isFinite(originalOwner) ? (teamsById.get(originalOwner)?.abbr ?? null) : null,
    currentOwnerAbbr: Number.isFinite(currentOwner) ? (teamsById.get(currentOwner)?.abbr ?? null) : null,
    label: pickLabel(pick),
  };
}

function getExpiringPlayers(teamId) {
  const roster = cache.getPlayersByTeam(teamId);
  return roster.filter((p) => {
    const yearsLeft = Number(
      p?.contract?.yearsRemaining
        ?? p?.contract?.years
        ?? p?.years
        ?? p?.contractYearsLeft
        ?? 2,
    );
    return yearsLeft <= 1 && (p?.ovr ?? 0) >= 72;
  });
}

function computeOfferType({ userDirection, aiDirection, userCapRoom, week }) {
  const nearDeadline = week >= 10;
  if (aiDirection === 'contender' && (userDirection === 'rebuilding' || userDirection === 'retool')) {
    return nearDeadline ? 'deadline_rental' : 'contender_veteran_push';
  }
  if (aiDirection === 'rebuilding' && userDirection === 'contender') {
    return 'pick_package';
  }
  if (userCapRoom >= 28 && aiDirection !== 'contender') {
    return 'cap_dump_opportunity';
  }
  if (aiDirection === 'desperate') {
    return 'shake_up_offer';
  }
  return 'depth_swap';
}

function offerReasonCopy(type, aiAbbr, needPos, week) {
  if (type === 'deadline_rental') return `${aiAbbr} is in a win-now window entering the deadline and wants immediate ${needPos} help.`;
  if (type === 'contender_veteran_push') return `${aiAbbr} sees your veteran as a playoff rotation fit and is willing to pay now.`;
  if (type === 'pick_package') return `${aiAbbr} is collecting future assets and targeting your long-term timeline.`;
  if (type === 'cap_dump_opportunity') return `${aiAbbr} is tight against the cap and floated a salary-balancing deal.`;
  if (type === 'shake_up_offer') return `${aiAbbr} is underperforming and trying a change-of-scenery move.`;
  if (week >= 12) return `${aiAbbr} is reacting to late-season roster pressure.`;
  return `${aiAbbr} is addressing a ${needPos} need with a depth-for-depth framework.`;
}

function stanceCopy(aiDirection, offerType, nearDeadline) {
  if (aiDirection === 'contender' && nearDeadline) return 'Deadline push';
  if (aiDirection === 'contender') return 'Playoff push';
  if (aiDirection === 'rebuilding') return offerType === 'pick_package' ? 'Future-first posture' : 'Asset cycling';
  if (aiDirection === 'desperate') return 'Pressure is on';
  return 'Roster balance';
}

function getDeadlinePressure(week, aiDirection) {
  if (week >= 13) return aiDirection === 'contender' ? 1.18 : 1.08;
  if (week >= 10) return aiDirection === 'contender' ? 1.1 : 1.02;
  return 1.0;
}

/**
 * The AI's sweetener pick: a TRADABLE pick (not spent, not a past season —
 * getPickTradability) of the league year or later. `season` is the league's
 * calendar year (meta.year); the ordinal meta.season matched every pick.
 */
function resolveTradablePick(team, season, preferredRound = 3, pickTradability = null) {
  const ctx = pickTradability ?? buildPickTradabilityContext(null, { currentYear: season });
  const pool = filterTradablePicks(team?.picks, ctx)
    .filter((pk) => (resolvePickSeason(pk) ?? -Infinity) >= season)
    .sort((a, b) => {
      const aSeason = resolvePickSeason(a) ?? 0;
      const bSeason = resolvePickSeason(b) ?? 0;
      if (aSeason !== bSeason) return aSeason - bSeason;
      return Number(a?.round ?? 7) - Number(b?.round ?? 7);
    });
  const preferred = pool.find((pk) => Number(pk?.round ?? 7) >= preferredRound);
  return preferred ?? pool[0] ?? null;
}

export function buildOfferSignature(offer) {
  const givePlayers = [...(offer?.offering?.playerIds ?? [])].sort().join(',');
  const getPlayers = [...(offer?.receiving?.playerIds ?? [])].sort().join(',');
  const giveRounds = (offer?.offeringPickSnapshots ?? [])
    .map((pk) => `${pk?.season ?? '?'}-R${pk?.round ?? '?'}`)
    .sort()
    .join(',');
  const getRounds = (offer?.receivingPickSnapshots ?? [])
    .map((pk) => `${pk?.season ?? '?'}-R${pk?.round ?? '?'}`)
    .sort()
    .join(',');
  return `${offer?.offeringTeamId}|${offer?.offerType}|${givePlayers}|${getPlayers}|${giveRounds}|${getRounds}`;
}

export function shouldSkipOfferFromMemory({ offer, week, memory }) {
  const signature = buildOfferSignature(offer);
  const memoryRow = memory?.[signature];
  if (!memoryRow) return false;
  const weeksAgo = week - Number(memoryRow.lastWeek ?? 0);
  if (weeksAgo >= 3) return false;
  const deadlineShift = Number(memoryRow.lastWeek ?? 0) < 10 && week >= 10;
  const directionShift = memoryRow.lastDirection && memoryRow.lastDirection !== offer.offeringDirection;
  return !(deadlineShift || directionShift);
}

export function evaluateCounterOffer({
  aiTeam,
  userTeam,
  week = 1,
  aiDirection = 'balanced',
  offerType = 'depth_swap',
  aiReceivesValue = 0,
  aiGivesValue = 0,
  hasUserPickSweetener = false,
  hasAiPickSweetener = false,
  isCounterRound = true,
}) {
  const pressure = getDeadlinePressure(week, aiDirection);
  const expiringAiCount = getExpiringPlayers(aiTeam?.id).length;
  const capRoom = Number(aiTeam?.capRoom ?? 0);
  const capStress = capRoom < 6 ? 1.08 : 1.0;
  const rebuilderDiscount = aiDirection === 'rebuilding' && hasUserPickSweetener ? 0.94 : 1.0;
  const contenderPremium = aiDirection === 'contender' ? 1.04 : 1.0;
  const urgencyFactor = aiDirection === 'desperate' ? 0.98 : 1.0;
  const expiringFactor = expiringAiCount > 0 && offerType === 'deadline_rental' ? 0.97 : 1.0;
  const askMultiplier = pressure * capStress * rebuilderDiscount * contenderPremium * urgencyFactor * expiringFactor;
  const requiredValue = aiGivesValue * askMultiplier;
  const closeGap = requiredValue - aiReceivesValue;

  if (aiReceivesValue >= requiredValue) {
    return {
      status: 'accepts',
      stance: aiDirection === 'contender' ? 'Good enough for us to move now.' : 'That closes the value gap.',
      reason: `${aiTeam?.abbr ?? 'They'} sign off on this counter.`,
      rejectionType: null,
    };
  }

  const sweetenerNeeded = closeGap <= 180 && !hasUserPickSweetener;
  const salaryStress = capRoom < 4;
  const rebuilderPivot = aiDirection === 'rebuilding' && !hasUserPickSweetener;
  if (isCounterRound && (closeGap <= 280 || sweetenerNeeded || hasAiPickSweetener || salaryStress || rebuilderPivot)) {
    const askHint = salaryStress
      ? 'balance_salary'
      : sweetenerNeeded
        ? 'add_pick'
        : rebuilderPivot
          ? 'add_young_asset'
          : 'add_depth_piece';
    const reason = askHint === 'balance_salary'
      ? `${aiTeam?.abbr ?? 'They'} are close but need cap relief to finalize this.`
      : askHint === 'add_young_asset'
        ? `${aiTeam?.abbr ?? 'They'} need younger controllable value in this counter.`
        : askHint === 'add_pick'
          ? `${aiTeam?.abbr ?? 'They'} like the framework but want pick compensation to close it.`
          : `${aiTeam?.abbr ?? 'They'} are close, but need one more sweetener.`;
    return {
      status: 'asks_more',
      stance: 'We need a small realistic adjustment to close this.',
      reason,
      askHint,
      rejectionType: askHint === 'balance_salary' ? 'cap' : 'value',
    };
  }

  return {
    status: 'rejects',
    stance: 'They are not moving off this price.',
    reason: closeGap > 700
      ? `${aiTeam?.abbr ?? 'They'} pass on that counter due to a major value gap.`
      : aiDirection === 'contender'
        ? `${aiTeam?.abbr ?? 'They'} pass — their current team direction prefers immediate contributors.`
        : `${aiTeam?.abbr ?? 'They'} pass on that counter.`,
    askHint: closeGap > 700 ? 'major_upgrade' : aiDirection === 'rebuilding' ? 'younger_asset' : 'value_gap',
    rejectionType: closeGap > 700 ? 'value' : aiDirection === 'contender' ? 'direction' : 'fit',
  };
}

/**
 * Phase 4 Opus: AI-Initiated Trade Proposals
 * The AI evaluates the user's roster for surplus and needs, and generates
 * 1-2 trade proposals from AI teams that match those needs.
 */
export function generateAITradeProposalsForUser({
  existingOffers = [],
  offerMemory = {},
} = {}) {
  const meta = cache.getMeta();
  if (!meta || meta.phase !== 'regular') return [];

  const userTeamId = Number(meta.userTeamId);
  if (!Number.isFinite(userTeamId)) return [];

  const allTeams = cache.getAllTeams();
  const teamsById = new Map(allTeams.map((team) => [Number(team.id), team]));
  const userTeam = allTeams.find((t) => Number(t.id) === userTeamId);
  if (!userTeam) return [];

  const userNeeds = getTeamNeeds(userTeamId);
  const userSurplus = getSurplusPlayers(userTeamId);
  const userExpiring = getExpiringPlayers(userTeamId);
  const userDirection = classifyTeamDirection(userTeam, meta.currentWeek ?? 1);
  const userCapRoom = Number(userTeam?.capRoom ?? 0);
  const week = Number(meta?.currentWeek ?? 1);
  const nearDeadline = week >= 10;

  // Keep offers occasional and contextual.
  const baseChance = nearDeadline ? 0.55 : 0.35;
  if (U.random() > baseChance) return [];

  const aiTeams = U.shuffle(allTeams.filter((t) => Number(t.id) !== userTeamId));
  const proposals = [];
  const usedPlayerIds = new Set();

  for (const aiTeam of aiTeams) {
    if (proposals.length >= 2) break;
    if (U.random() < 0.45 && proposals.length >= 1) continue;

    const aiDirection = classifyTeamDirection(aiTeam, week);
    const aiSurplus = getSurplusPlayers(aiTeam.id);
    const aiNeeds = getTeamNeeds(aiTeam.id);
    const aiExpiring = getExpiringPlayers(aiTeam.id);
    if (aiSurplus.length === 0 || aiNeeds.length === 0) continue;

    const topUserNeed = userNeeds[0];
    const topAiNeed = aiNeeds[0];
    if (!topUserNeed || !topAiNeed) continue;

    const aiOfferCandidate = aiSurplus.find((asset) =>
      asset?.pos === topUserNeed.pos && !usedPlayerIds.has(asset?.player?.id),
    ) ?? aiSurplus[0];

    const userCandidatePool = userSurplus.filter((asset) =>
      asset?.pos === topAiNeed.pos && !usedPlayerIds.has(asset?.player?.id),
    );

    let userAsset = userCandidatePool[0] ?? null;
    if (!userAsset && userDirection !== 'contender' && userExpiring.length > 0) {
      const expiring = userExpiring
        .filter((p) => !usedPlayerIds.has(p.id))
        .sort((a, b) => (b.ovr ?? 0) - (a.ovr ?? 0))[0];
      if (expiring) {
        userAsset = { pos: expiring.pos, value: calculatePlayerValue(expiring), player: expiring };
      }
    }
    if (!aiOfferCandidate || !userAsset) continue;

    const offerValue = aiOfferCandidate.value;
    const askValue = userAsset.value;
    if (offerValue <= 0 || askValue <= 0) continue;

    const directionTolerance = aiDirection === 'rebuilding' ? 0.2 : aiDirection === 'contender' ? 0.28 : 0.24;
    const tolerance = nearDeadline ? directionTolerance + 0.06 : directionTolerance;
    const withinRange = Math.abs(offerValue - askValue) / Math.max(offerValue, askValue) <= tolerance;
    if (!withinRange) continue;

    const offerType = computeOfferType({ userDirection, aiDirection, userCapRoom, week });
    const urgency = nearDeadline && aiDirection === 'contender' ? 'high' : aiDirection === 'desperate' ? 'high' : 'medium';
    const offerRealism = evaluateTradeActionRealism({
      acquiringTeam: userTeam,
      acquiringRoster: cache.getPlayersByTeam(userTeamId),
      acquiringStrategy: buildAiTeamStrategy({ team: userTeam, roster: cache.getPlayersByTeam(userTeamId), league: { year: meta?.year, phase: meta?.phase }, phase: meta?.phase, year: meta?.year }),
      player: aiOfferCandidate.player,
      positionalNeed: 1 + Number(topUserNeed?.urgency ?? 0) / 50,
    });
    const realismTags = buildTradeRealismReasonTags(offerRealism);
    const reason = [offerReasonCopy(offerType, aiTeam.abbr, topUserNeed.pos, week), ...realismTags].join(' · ');
    const stance = stanceCopy(aiDirection, offerType, nearDeadline);
    const offeringPickSnapshots = [];
    const receivingPickSnapshots = [];
    const offeringPickIds = [];

    const proposal = {
      id: `offer_${meta?.season ?? meta?.year ?? 1}_${week}_${aiTeam.id}_${aiOfferCandidate.player.id}_${Date.now()}`,
      week,
      createdWeek: week,
      season: meta?.season ?? meta?.year ?? 1,
      offeringTeamId: aiTeam.id,
      offeringTeamAbbr: aiTeam.abbr,
      offeringTeamName: aiTeam.name,
      offeringDirection: aiDirection,
      offerType,
      urgency,
      stance,
      reason,
      context: {
        deadlineProximity: nearDeadline ? 'near' : 'early',
        userDirection,
        userCapRoom: Math.round(userCapRoom),
      },
      offering: { playerIds: [aiOfferCandidate.player.id], pickIds: offeringPickIds },
      receiving: { playerIds: [userAsset.player.id], pickIds: [] },
      offeringPickSnapshots,
      receivingPickSnapshots,
      offeringPlayerSnapshots: [playerSnapshot(aiOfferCandidate.player)].filter(Boolean),
      receivingPlayerSnapshots: [playerSnapshot(userAsset.player)].filter(Boolean),
      offeringPlayerId: aiOfferCandidate.player.id,
      offeringPlayerName: aiOfferCandidate.player.name,
      receivingPlayerId: userAsset.player.id,
      receivingPlayerName: userAsset.player.name,
      userNeedPositions: userNeeds.map((need) => need.pos).slice(0, 4),
      userSurplusPositions: userSurplus.map((asset) => asset.pos).slice(0, 4),
      offeringNeedPositions: aiNeeds.map((need) => need.pos).slice(0, 4),
      offeringSurplusPositions: aiSurplus.map((asset) => asset.pos).slice(0, 4),
      expiresAfterWeek: week + 2,
      timestamp: Date.now(),
    };
    proposal.signature = buildOfferSignature(proposal);

    usedPlayerIds.add(aiOfferCandidate.player.id);
    usedPlayerIds.add(userAsset.player.id);

    // Rebuilders sometimes add a late pick sweetener near deadline.
    if (
      offerType === 'pick_package'
      && nearDeadline
      && U.random() < 0.35
    ) {
      const preferredRound = U.random() < 0.65 ? 3 : 4;
      const aiPick = resolveTradablePick(
        aiTeam,
        Number(meta?.year ?? meta?.season ?? 1),
        preferredRound,
        buildPickTradabilityContext(meta, { currentYear: meta?.year ?? meta?.season ?? null }),
      );
      if (aiPick?.id != null) {
        proposal.offering.pickIds.push(aiPick.id);
        const snapshot = pickSnapshot(aiPick, teamsById);
        if (snapshot) proposal.offeringPickSnapshots.push(snapshot);
      }
    }

    if (shouldSkipOfferFromMemory({ offer: proposal, week, memory: offerMemory })) continue;
    if (existingOffers.some((existing) => buildOfferSignature(existing) === buildOfferSignature(proposal))) continue;

    proposals.push(proposal);
  }

  return proposals;
}
