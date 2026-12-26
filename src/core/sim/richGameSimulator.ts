import { schemeMatchupDelta, schemeRunDelta, type SchemeExecution } from './schemeExecution.ts';
import { resolveMatchup, DEFAULT_NORMALIZATION_CONSTANT } from './matchupEngine.ts';
import type { AttributesV2 } from '../../types/player.ts';
import { resolvePassCallBias, type DerivedGamePlanMultipliers } from './gamePlanMultipliers.ts';
import { createOffensiveLedger } from './offensiveLedger.ts';
import { isAvailableForGameDay } from '../holdouts/holdoutEngine.js';
import { archiveGameStats } from '../playerSeasonStatsArchive.js';
import { decideLateGameSequence } from '../simulation/clockManager.js';
import { applyMoraleToEffectiveOvr } from './moraleSimModifier.js';
import { DEPTH_CHART_ROWS, getCanonicalScrimmageAssignment, isPlayerEligibleForDepthRow } from '../depthChart.js';
import { decideRichFourthDown, fieldGoalDistance, fieldGoalMakeProbability, missedFieldGoalYardLine, resolvePuntPlacement } from './richFourthDown.ts';

/**
 * Red-zone compression passed to matchupEngine (success odds only, scaled by
 * depth inside the opponent 20; never yardage). PR I3 calibration: 0.30 was the
 * approved floor and the single 0.35 check kept the untouched four-season
 * engineSoak gate green, so 0.35 is locked.
 */
export const RICH_RED_ZONE_COMPRESSION = 0.35;

export type DriveResult = 'TD' | 'FG' | 'MissedFG' | 'Punt' | 'INT' | 'Fumble' | 'Downs';

export interface DriveSummaryItem {
  drive: number;
  team: 'home' | 'away';
  result: DriveResult;
  yards: number;
  plays: number;
  topSeconds: number;
}

export interface SimPlayerRef {
  id: number | string;
  name: string;
  pos: string;
  ovr?: number;
  /** Optional morale score (0–100). Absent on old saves; treated as 0 modifier. */
  morale?: number;
  /**
   * 1-based depth-chart order (1 = starter). Absent/invalid on old saves;
   * those players keep payload insertion order and receive no starter boost.
   */
  teamId?: number | string;
  injured?: boolean;
  status?: string;
  depthOrder?: number | null;
  /** Authoritative row attached to depthOrder; absent legacy order is not promoted. */
  depthRowKey?: string | null;
  secondaryPositions?: string[];
  positions?: string[];
}

export interface TeamStatLine {
  plays: number;
  firstDowns: number;
  passAtt: number;
  passComp: number;
  passYd: number;
  passYards: number;
  passTD: number;
  rushAtt: number;
  rushYd: number;
  rushYards: number;
  rushTD: number;
  totalYards: number;
  sackYards: number;
  netPassYards: number;
  yardsPerPlay: number;
  turnovers: number;
  sacksAllowed: number;
  sacksMade: number;
  interceptions: number;
  redZoneTrips: number;
  redZoneScores: number;
  explosivePlays: number;
  successRate: number;
  fieldGoalsMade: number;
  fieldGoalsAttempted: number;
  extraPointsMade: number;
  extraPointsAttempted: number;
  punts: number;
  puntYards: number;
  kickReturns: number;
  kickReturnYards: number;
  puntReturns: number;
  puntReturnYards: number;
}

export interface GameEventDigestItem {
  quarter: number;
  clockSec: number;
  team: 'home' | 'away' | 'neutral';
  type: 'touchdown' | 'field_goal' | 'turnover' | 'sack' | 'explosive_play' | 'lead_change' | 'swing' | 'final_takeaway' | 'overtime';
  text: string;
  homeScore: number;
  awayScore: number;
}

export interface AdvancedGameStats {
  targets: number;
  receptionsAllowed: number;
  coverageTargets: number;
  coverageCompletionsAllowed: number;
  drops: number;
  battedPasses: number;
  sacksAllowed: number;
  sacksMade: number;
}

export interface RichGameSummary {
  gameId: number | string;
  homeTeamId: number;
  awayTeamId: number;
  gameDayUnits?: { home: { offense: Array<number | string>; defense: Array<number | string> }; away: { offense: Array<number | string>; defense: Array<number | string> } };
  homeScore: number;
  awayScore: number;
  totalPlays: number;
  homePassYards: number;
  awayPassYards: number;
  homeSuccessRate: number;
  awaySuccessRate: number;
  normalizationConstant: number;
  topReason1: string | null;
  topReason2: string | null;
  quarterScores: { home: number[]; away: number[] };
  driveSummary: DriveSummaryItem[];
  teamStats: { home: TeamStatLine; away: TeamStatLine };
  boxScore: {
    home: Record<string, { name: string; pos: string; stats: Record<string, number> }>;
    away: Record<string, { name: string; pos: string; stats: Record<string, number> }>;
  };
  playDigest: GameEventDigestItem[];
  scoringSummary: Array<{
    id: string;
    quarter: number;
    clock: string;
    teamId: number;
    teamAbbr: string;
    type: string;
    scoreType: string;
    points: number;
    text: string;
    scoreAfter: { home: number; away: number };
  }>;
  playLogs: Array<{ quarter: number; clockSec: number; text: string; scoreHomeAfter: number; scoreAwayAfter: number }>;
  summary: {
    storyline: string;
    headlineMoments: string[];
  };
  recapText: string;
  /** True when regulation (4 quarters) ended with the score level. */
  regulationTied: boolean;
  /**
   * Overtime outcome. The rich engine never returns a tied final score:
   * downstream playoff code resolves `homeScore >= awayScore` as a silent home
   * win, so every tie is resolved here — by sudden-death OT play, or (after
   * capped OT periods) by a seeded walk-off field goal.
   */
  overtime: { played: boolean; periods: number; decidedBy: 'score' | 'deadlock_fg' | null };
  /** Which sides received the end-of-game shutout floor FG (pre-floor score was 0). */
  shutoutFloorApplied: { home: boolean; away: boolean };
  advancedAttribution?: Record<string, AdvancedGameStats>;
  simFactors: {
    home: { qbRating: number; rushYpc: number; successRate: number; passRate: number; defensiveBlitzFrequency: number; defensivePressureDelta: number; defensiveCoverageExposureDelta: number; defensiveExplosiveRiskDelta: number };
    away: { qbRating: number; rushYpc: number; successRate: number; passRate: number; defensiveBlitzFrequency: number; defensivePressureDelta: number; defensiveCoverageExposureDelta: number; defensiveExplosiveRiskDelta: number };
  };
}

export interface RichMatchupPayload {
  gameId: number | string;
  seed?: number;
  weather?: 'clear' | 'rain' | 'snow' | 'wind';
  normalizationConstant?: number;
  homeTeamId: number;
  awayTeamId: number;
  /** Neutral site (the Super Bowl): no per-game home edge for the designated home team. */
  neutralSite?: boolean;
  gameDayUnits?: RichGameSummary['gameDayUnits'];
  homeSchemeFit?: SchemeExecution;
  awaySchemeFit?: SchemeExecution;
  homeOffense: AttributesV2;
  awayOffense: AttributesV2;
  homeDefense: AttributesV2;
  awayDefense: AttributesV2;
  homePlayers?: SimPlayerRef[];
  awayPlayers?: SimPlayerRef[];
  homePrepMultipliers?: DerivedGamePlanMultipliers;
  awayPrepMultipliers?: DerivedGamePlanMultipliers;
  /** Season year; required when playerStatsStore is provided for archival. */
  year?: number;
  /** Mutable sparse advanced-stats store; mutated in place when year is also set. */
  playerStatsStore?: Record<string, Record<string, AdvancedGameStats>>;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** 1-based depth order, or 9999 when the player has no chart assignment. */
type SimWorkloadRow = (typeof DEPTH_CHART_ROWS)[number];
type SimWorkloadCache = WeakMap<SimPlayerRef, WeakMap<readonly string[], SimWorkloadRow>>;
type SimWorkloadPoolCache = WeakMap<SimPlayerRef[], WeakMap<readonly string[], SimPlayerRef[]>>;

const QB_WORKLOAD_ROWS = ['QB'] as const;
const RUSHING_WORKLOAD_ROWS = ['RB', 'QB', 'WR'] as const;
const RECEIVING_WORKLOAD_ROWS = ['WR', 'TE', 'RB'] as const;
const PASS_RUSH_WORKLOAD_ROWS = ['EDGE', 'IDL', 'LB'] as const;
const COVERAGE_WORKLOAD_ROWS = ['CB', 'S', 'LB'] as const;
const DEFENSIVE_WORKLOAD_ROWS = ['EDGE', 'IDL', 'LB', 'CB', 'S'] as const;
const BLOCKING_WORKLOAD_ROWS = ['OL', 'TE', 'RB', 'QB'] as const;

function resolveSimDepthOrder(player: SimPlayerRef, relevantRows: readonly string[], cache: SimWorkloadCache): number {
  const rowKey = String(player?.depthRowKey ?? '');
  const row = resolveSimWorkloadRow(player, relevantRows, cache);
  const n = Number(player?.depthOrder);
  return row?.key === rowKey
    && Number.isFinite(n) && n > 0 ? n : 9999;
}

/** Legacy starter weights from playExecution.pickStarterWeighted (x2.2 / x1.3). */
function depthUsageMultiplier(player: SimPlayerRef, relevantRows: readonly string[], cache: SimWorkloadCache): number {
  const order = resolveSimDepthOrder(player, relevantRows, cache);
  if (order === 1) return 2.2;
  if (order === 2) return 1.3;
  return 1;
}

/**
 * Touch-share tables by depth slot (relative weights; index 0 = depth 1).
 * NFL usage concentrates touches on the chart's starters: a lead back takes
 * roughly 60% of team carries with a meaningful RB2 rotation, and the WR1 sees
 * roughly 30% of targets while WR2, TE1 and RB checkdowns stay involved.
 * Players beyond the listed slots inherit the last slot's weight; a row with no
 * authoritative chart at all (old saves) falls back to the flat UNCHARTED weight
 * so no starter boost is invented from payload order.
 */
const RUSH_SHARE_BY_SLOT: Readonly<Record<string, readonly number[]>> = Object.freeze({
  RB: [62, 22, 5, 1],
  WR: [1.5, 1, 0.5, 0.3],
  QB: [0],
});
const RUSH_SHARE_UNCHARTED: Readonly<Record<string, number>> = Object.freeze({ RB: 10, WR: 0.5, QB: 0 });
const TARGET_SHARE_BY_SLOT: Readonly<Record<string, readonly number[]>> = Object.freeze({
  WR: [33, 20, 12, 3, 1.5, 1],
  TE: [16, 4, 1],
  RB: [10, 4, 1.5, 0.5],
});
const TARGET_SHARE_UNCHARTED: Readonly<Record<string, number>> = Object.freeze({ WR: 6, TE: 5, RB: 3 });
/** QB1 designed-run / scramble share of team carries (kneels are credited separately). */
const QB1_DESIGNED_CARRY_SHARE = 0.09;

/**
 * Relative touch weight per player from depth slot and a mild rating modifier
 * (a 90 OVR backup gains ~25% weight, never a starter's full share).
 */
function depthShareWeights(
  players: SimPlayerRef[],
  relevantRows: readonly string[],
  cache: SimWorkloadCache,
  slotTable: Readonly<Record<string, readonly number[]>>,
  unchartedTable: Readonly<Record<string, number>>,
  rating: (p: SimPlayerRef) => number,
): number[] {
  const rows = players.map((p) => resolveSimWorkloadRow(p, relevantRows, cache)?.key ?? '');
  const orders = players.map((p) => resolveSimDepthOrder(p, relevantRows, cache));
  const chartedRows = new Set(rows.filter((_row, i) => orders[i] !== 9999));
  return players.map((p, i) => {
    const slots = slotTable[rows[i]] ?? [0];
    const slotWeight = orders[i] !== 9999
      ? slots[Math.min(orders[i], slots.length) - 1]
      : chartedRows.has(rows[i]) ? slots[slots.length - 1] : (unchartedTable[rows[i]] ?? 0);
    return Math.max(0, slotWeight * clamp(rating(p) / 70, 0.75, 1.3));
  });
}

function compareSimPlayersByDepth(relevantRows: readonly string[], cache: SimWorkloadCache) {
  return (a: SimPlayerRef, b: SimPlayerRef): number => {
    const aOrder = resolveSimDepthOrder(a, relevantRows, cache);
    const bOrder = resolveSimDepthOrder(b, relevantRows, cache);
    const aHas = aOrder !== 9999;
    const bHas = bOrder !== 9999;
    // Old saves without usable row identity keep payload insertion order.
    if (!aHas && !bHas) return 0;
    if (aOrder !== bOrder) return aOrder - bOrder;
    const ovrDelta = Number(b?.ovr ?? 70) - Number(a?.ovr ?? 70);
    if (ovrDelta !== 0) return ovrDelta;
    return String(a?.id ?? '').localeCompare(String(b?.id ?? ''));
  };
}

/** Resolve a workload role exclusively through the canonical depth-row authority. */
function resolveSimWorkloadRow(player: SimPlayerRef, relevantRows: readonly string[], cache: SimWorkloadCache): SimWorkloadRow | null {
  const playerCache = cache.get(player) ?? new WeakMap<readonly string[], SimWorkloadRow>();
  const cached = playerCache.get(relevantRows);
  if (cached) return cached;
  const rows = DEPTH_CHART_ROWS.filter((row) => row.group !== 'SPECIAL' && relevantRows.includes(row.key));
  const canonicalAssignment = getCanonicalScrimmageAssignment(player);
  const assigned = canonicalAssignment
    ? rows.find((row) => row.key === canonicalAssignment.rowKey) ?? null
    : null;
  if (canonicalAssignment && !assigned) return null;
  const primaryPos = String(player.pos ?? '').toUpperCase();
  const resolved = assigned ?? rows.find((row) => row.match.includes(primaryPos))
    ?? rows.find((row) => isPlayerEligibleForDepthRow(player, row))
    ?? null;
  if (resolved) playerCache.set(relevantRows, resolved);
  cache.set(player, playerCache);
  return resolved;
}

function simWorkloadPool(players: SimPlayerRef[], relevantRows: readonly string[], cache: SimWorkloadCache, poolCache: SimWorkloadPoolCache): SimPlayerRef[] {
  const cachedPools = poolCache.get(players) ?? new WeakMap<readonly string[], SimPlayerRef[]>();
  const cached = cachedPools.get(relevantRows);
  if (cached) return cached;
  const pool = players.filter((player) => resolveSimWorkloadRow(player, relevantRows, cache));
  cachedPools.set(relevantRows, pool);
  poolCache.set(players, cachedPools);
  return pool;
}

// Rough offense-vs-defense edge (~[-50,50]) used to scale two-point success odds.
function offenseScoreEdge(offense: AttributesV2, defense: AttributesV2): number {
  const off = ((offense.throwAccuracyShort ?? 50) + (offense.routeRunning ?? 50) + (offense.passBlockStrength ?? 50)) / 3;
  const def = ((defense.passRush ?? 50) + (defense.pressCoverage ?? 50) + (defense.zoneCoverage ?? 50)) / 3;
  return off - def;
}

const NEUTRAL_PREP: DerivedGamePlanMultipliers = {
  passSuccessDelta: 0,
  rushSuccessDelta: 0,
  explosivePlayDelta: 0,
  turnoverAvoidanceDelta: 0,
  redZoneDelta: 0,
  fatigueDisciplineDelta: 0,
  chemistryPenalty: 0,
  blitzFrequency: 30,
  blitzPressureDelta: 0,
  blitzCoverageExposureDelta: 0,
  blitzExplosiveRiskDelta: 0,
  score: 0,
  netImpact: 0,
  severity: 'ready',
  activeReasons: [],
};

function applyPrepToOffenseAttributes(
  offense: AttributesV2,
  prep: DerivedGamePlanMultipliers,
  playType: 'pass' | 'run',
  isRedZone: boolean,
): AttributesV2 {
  const passDelta = prep.passSuccessDelta + prep.chemistryPenalty;
  const rushDelta = prep.rushSuccessDelta + prep.chemistryPenalty;
  const explosiveDelta = prep.explosivePlayDelta;
  const disciplineDelta = prep.turnoverAvoidanceDelta + prep.fatigueDisciplineDelta;
  const redZoneDelta = isRedZone ? prep.redZoneDelta : 0;

  const passBoost = playType === 'pass' ? passDelta : 0;
  const runBoost = playType === 'run' ? rushDelta : 0;

  const point = (value: number, delta: number, scale = 42) => clamp(value + (delta * scale), 25, 99);
  return {
    ...offense,
    throwAccuracyShort: point(offense.throwAccuracyShort, passBoost + disciplineDelta * 0.35 + redZoneDelta * 0.25),
    throwAccuracyDeep: point(offense.throwAccuracyDeep, passBoost * 0.85 + explosiveDelta + redZoneDelta * 0.2),
    throwPower: point(offense.throwPower, explosiveDelta * 0.75 + passBoost * 0.3),
    release: point(offense.release, passBoost * 0.8 + disciplineDelta * 0.25),
    routeRunning: point(offense.routeRunning, passBoost * 0.75 + explosiveDelta * 0.4),
    separation: point(offense.separation, passBoost * 0.7 + explosiveDelta * 0.5),
    catchInTraffic: point(offense.catchInTraffic, disciplineDelta * 0.65 + redZoneDelta * 0.4),
    ballTracking: point(offense.ballTracking, explosiveDelta * 0.7 + passBoost * 0.25),
    decisionMaking: point(offense.decisionMaking, disciplineDelta * 0.9 + passBoost * 0.2 + runBoost * 0.2),
    pocketPresence: point(offense.pocketPresence, disciplineDelta * 0.75 + passBoost * 0.2),
    passBlockFootwork: point(offense.passBlockFootwork, passBoost * 0.3 + runBoost * 0.45 + disciplineDelta * 0.25),
    passBlockStrength: point(offense.passBlockStrength, runBoost * 0.65 + disciplineDelta * 0.4 + redZoneDelta * 0.2),
  };
}

function makeRng(seed = 1): () => number {
  let t = seed >>> 0;
  return () => {
    t = (t + 0x6D2B79F5) | 0;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r ^= r + Math.imul(r ^ (r >>> 7), 61 | r);
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

function getPlayType(
  state: { down: number; distance: number; quarter: number; clockSec: number; homeScore: number; awayScore: number; possession: 'home' | 'away' },
  rng: () => number,
  prep: DerivedGamePlanMultipliers,
): 'pass' | 'run' {
  const offenseLead = state.possession === 'home' ? state.homeScore - state.awayScore : state.awayScore - state.homeScore;
  let passProb = 0.49;
  if (state.down === 1) passProb -= 0.06;
  if (state.down === 2 && state.distance <= 5) passProb -= 0.05;
  if (state.down === 3 && state.distance >= 7) passProb += 0.21;
  if (state.down === 4) passProb += state.distance >= 2 ? 0.33 : 0.1;
  if (state.distance >= 10) passProb += 0.1;
  if (state.distance <= 2) passProb -= 0.07;
  if (state.quarter === 4 && state.clockSec <= 240 && offenseLead < 0) passProb += 0.2;
  if (state.quarter === 4 && state.clockSec <= 240 && offenseLead > 7) passProb -= 0.16;
  if (state.quarter >= 3 && offenseLead >= 10) passProb -= 0.08;
  if (state.quarter >= 3 && offenseLead <= -10) passProb += 0.08;

  passProb = clamp(passProb + resolvePassCallBias(prep) + (rng() - 0.5) * 0.1, 0.25, 0.82);
  return rng() <= passProb ? 'pass' : 'run';
}

function defaultPlayers(teamId: number, side: 'home' | 'away'): SimPlayerRef[] {
  const prefix = side === 'home' ? 'H' : 'A';
  return [
    { id: `${teamId}-${prefix}-QB1`, name: `${prefix} QB1`, pos: 'QB', ovr: 78 },
    { id: `${teamId}-${prefix}-RB1`, name: `${prefix} RB1`, pos: 'RB', ovr: 76 },
    { id: `${teamId}-${prefix}-RB2`, name: `${prefix} RB2`, pos: 'RB', ovr: 73 },
    { id: `${teamId}-${prefix}-WR1`, name: `${prefix} WR1`, pos: 'WR', ovr: 79 },
    { id: `${teamId}-${prefix}-WR2`, name: `${prefix} WR2`, pos: 'WR', ovr: 75 },
    { id: `${teamId}-${prefix}-TE1`, name: `${prefix} TE1`, pos: 'TE', ovr: 74 },
    { id: `${teamId}-${prefix}-EDGE1`, name: `${prefix} EDGE1`, pos: 'EDGE', ovr: 77 },
    { id: `${teamId}-${prefix}-LB1`, name: `${prefix} LB1`, pos: 'LB', ovr: 75 },
    { id: `${teamId}-${prefix}-CB1`, name: `${prefix} CB1`, pos: 'CB', ovr: 77 },
    { id: `${teamId}-${prefix}-S1`, name: `${prefix} S1`, pos: 'S', ovr: 74 },
    { id: `${teamId}-${prefix}-K1`, name: `${prefix} K1`, pos: 'K', ovr: 73 },
    { id: `${teamId}-${prefix}-P1`, name: `${prefix} P1`, pos: 'P', ovr: 72 },
  ];
}


function pickWeightedPlayer(players: SimPlayerRef[], rng: () => number, weight: (p: SimPlayerRef) => number, relevantRows: readonly string[], cache: SimWorkloadCache): SimPlayerRef | null {
  if (!players.length) return null;
  const idx = chooseWeightedIndex(players.map((player) => Math.max(1, weight(player) * depthUsageMultiplier(player, relevantRows, cache))), rng);
  return players[idx] ?? players[0] ?? null;
}

function chooseWeightedIndex(weights: number[], rng: () => number): number {
  const total = weights.reduce((sum, w) => sum + Math.max(0, w), 0);
  if (total <= 0) return 0;
  const target = rng() * total;
  let rolling = 0;
  for (let i = 0; i < weights.length; i += 1) {
    rolling += Math.max(0, weights[i]);
    if (rolling >= target) return i;
  }
  return weights.length - 1;
}

function distributeTotal(total: number, contributors: SimPlayerRef[], rng: () => number, weightFn: (p: SimPlayerRef, idx: number) => number, relevantRows: readonly string[], cache: SimWorkloadCache): number[] {
  const allocations = new Array(contributors.length).fill(0);
  if (contributors.length === 0 || total <= 0) return allocations;
  const weights = contributors.map((player, idx) => Math.max(0, weightFn(player, idx) * depthUsageMultiplier(player, relevantRows, cache)));
  for (let i = 0; i < total; i += 1) {
    const idx = chooseWeightedIndex(weights, rng);
    allocations[idx] += 1;
  }
  return allocations;
}

function toBoxScore(players: SimPlayerRef[], statsById: Record<string, Record<string, number>>) {
  const box: Record<string, { name: string; pos: string; stats: Record<string, number> }> = Object.create(null);
  for (const player of players) {
    const key = String(player.id);
    if (!Object.hasOwn(statsById, key)) continue;
    box[key] = {
      name: player.name,
      pos: player.pos,
      stats: statsById[key],
    };
  }
  return box;
}

function buildQbRating(passComp: number, passAtt: number, passYd: number, passTd: number, interceptions: number): number {
  if (passAtt <= 0) return 78;
  const completionPct = passComp / passAtt;
  const yardsPerAttempt = passYd / passAtt;
  const tdRate = passTd / passAtt;
  const intRate = interceptions / passAtt;
  const rating = (((completionPct - 0.3) * 5 + (yardsPerAttempt - 3) * 0.25 + tdRate * 20 + 2.375 - intRate * 25) / 6) * 100;
  return Math.round(clamp(rating, 20, 158.3) * 10) / 10;
}

function formatClock(clockSec: number): string {
  const safe = Math.max(0, Math.round(clockSec));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

function addStats(target: Record<string, number>, patch: Record<string, number>) {
  for (const [key, value] of Object.entries(patch)) {
    target[key] = (target[key] ?? 0) + value;
  }
}

function pushDigest(
  digest: GameEventDigestItem[],
  entry: Omit<GameEventDigestItem, 'homeScore' | 'awayScore'>,
  score: { homeScore: number; awayScore: number },
) {
  digest.push({ ...entry, homeScore: score.homeScore, awayScore: score.awayScore });
}

export function simulateRichGame(payload: RichMatchupPayload): RichGameSummary {
  const rng = makeRng(payload.seed ?? 1);
  const homePlayers = (payload.homePlayers ?? defaultPlayers(payload.homeTeamId, 'home')).filter((p) => isAvailableForGameDay(p, { teamId: payload.homeTeamId }))
    .map((p) => ({ ...p, id: String(p.id) }));
  const awayPlayers = (payload.awayPlayers ?? defaultPlayers(payload.awayTeamId, 'away')).filter((p) => isAvailableForGameDay(p, { teamId: payload.awayTeamId }))
    .map((p) => ({ ...p, id: String(p.id) }));
  const workloadCache: SimWorkloadCache = new WeakMap();
  const workloadPoolCache: SimWorkloadPoolCache = new WeakMap();

  const ledgers = {
    home: createOffensiveLedger(homePlayers.map((p) => String(p.id)), `${payload.gameId}/home`),
    away: createOffensiveLedger(awayPlayers.map((p) => String(p.id)), `${payload.gameId}/away`),
  };
  const allIds = [...homePlayers, ...awayPlayers].map((p) => String(p.id));
  if (new Set(allIds).size !== allIds.length) throw new Error(`Stat attribution ${payload.gameId}: player belongs to both teams`);
  // A separate seeded stream selects runners without changing play/scoring RNG draws.
  const usageRng = makeRng((payload.seed ?? 1) ^ 0x41545452);
  const personnel = (players: SimPlayerRef[], side: string) => {
    const qbs = simWorkloadPool(players, QB_WORKLOAD_ROWS, workloadCache, workloadPoolCache).slice().sort(compareSimPlayersByDepth(QB_WORKLOAD_ROWS, workloadCache));
    const runners = simWorkloadPool(players, RUSHING_WORKLOAD_ROWS, workloadCache, workloadPoolCache).slice().sort(compareSimPlayersByDepth(RUSHING_WORKLOAD_ROWS, workloadCache));
    const receivers = simWorkloadPool(players, RECEIVING_WORKLOAD_ROWS, workloadCache, workloadPoolCache);
    if (!qbs.length || !runners.length || !receivers.length) throw new Error(`Stat attribution ${payload.gameId}/${side}: missing eligible QB, rusher, or receiver`);
    // Depth-slot carry shares: RB1 leads, RB2 rotates, WR jet/sweep touches are rare.
    const baseWeights = depthShareWeights(runners, RUSHING_WORKLOAD_ROWS, workloadCache, RUSH_SHARE_BY_SLOT, RUSH_SHARE_UNCHARTED,
      (p) => p.ovr ?? 70).map((w, i) => (runners[i].id === qbs[0].id ? 0 : w));
    const rawTotal = baseWeights.reduce((sum, w) => sum + w, 0);
    const restWeights = rawTotal > 0 ? baseWeights : runners.map((p) => (p.id === qbs[0].id ? 0 : 1));
    const total = restWeights.reduce((sum, w) => sum + w, 0);
    // QB1 keeps the 9% designed-carry share; the remainder follows the chart.
    const runnerWeights = total > 0
      ? restWeights.map((w, i) => (1 - QB1_DESIGNED_CARRY_SHARE) * w / total + (runners[i].id === qbs[0].id ? QB1_DESIGNED_CARRY_SHARE : 0))
      : runners.map((p) => (p.id === qbs[0].id ? 1 : 0));
    // Depth-slot target shares: WR1 ~30%, with WR2, TE1 and RB checkdowns viable.
    const receiverWeights = depthShareWeights(receivers, RECEIVING_WORKLOAD_ROWS, workloadCache, TARGET_SHARE_BY_SLOT, TARGET_SHARE_UNCHARTED,
      (p) => applyMoraleToEffectiveOvr(p.ovr ?? 70, p));
    return { qb: qbs[0], runners, runnerWeights, receivers, receiverWeights };
  };
  const units = { home: personnel(homePlayers, 'home'), away: personnel(awayPlayers, 'away') };

  // Per-game offensive "form" (hot/cold day). Sum of three rng draws approximates
  // a normal distribution; scaled to a meaningful success-input swing so favorites
  // don't win deterministically and final scores get NFL-like game-to-game spread.
  const drawForm = (): number => ((rng() + rng() + rng()) - 1.5) * 0.35;
  const homeOff1 = drawForm();
  const homeOff2 = drawForm();
  const awayOff1 = drawForm();
  const awayOff2 = drawForm();
  const homeDef1 = drawForm();
  const homeDef2 = drawForm();
  const awayDef1 = drawForm();
  const awayDef2 = drawForm();
  // Shared game-pace factor (tempo / conditions): positive = open game, negative = grind.
  const gamePace = drawForm();
  // Per-game home-edge (crowd noise, surface familiarity, etc.): helps home offense, hurts away.
  // The draw is always taken so a neutral-site game keeps the same rng stream.
  const homeEdgeDraw = drawForm();
  const homeEdge = payload.neutralSite === true ? 0 : homeEdgeDraw;
  // The sigmoid in matchupEngine is centered at 0; |formBias| beyond ~0.5 lets a
  // hot/cold day swamp talent entirely, so clamp the summed draws to [-0.5, 0.5].
  const clampFormBias = (raw: number): number => Math.max(-0.5, Math.min(0.5, raw));
  const homeFormBias = clampFormBias(homeOff1 + homeOff2 - awayDef1 - awayDef2 + gamePace + homeEdge);
  const awayFormBias = clampFormBias(awayOff1 + awayOff2 - homeDef1 - homeDef2 + gamePace - homeEdge);

  const state = {
    homeScore: 0,
    awayScore: 0,
    quarter: 1,
    clockSec: 900,
    down: 1,
    distance: 10,
    yardLine: 25,
    possession: 'home' as 'home' | 'away',
    normalizationConstant: payload.normalizationConstant ?? DEFAULT_NORMALIZATION_CONSTANT,
  };

  const quarterScores = { home: [0, 0, 0, 0], away: [0, 0, 0, 0] };
  // The team that did not receive the opening kickoff receives the second half.
  const openingPossession = state.possession;
  const digest: GameEventDigestItem[] = [];
  const reasonMap = new Map<string, number>();
  const homePrep = payload.homePrepMultipliers ?? NEUTRAL_PREP;
  const awayPrep = payload.awayPrepMultipliers ?? NEUTRAL_PREP;
  const homeSchemeDelta = schemeMatchupDelta(payload.homeSchemeFit, payload.awaySchemeFit);
  const awaySchemeDelta = schemeMatchupDelta(payload.awaySchemeFit, payload.homeSchemeFit);
  const homeRunSchemeDelta = schemeRunDelta(payload.homeSchemeFit);
  const awayRunSchemeDelta = schemeRunDelta(payload.awaySchemeFit);
  const advancedAttribution = new Map<string, AdvancedGameStats>();

  const stats = {
    home: { plays: 0, passAtt: 0, passComp: 0, passYd: 0, passTD: 0, rushAtt: 0, rushYd: 0, rushTD: 0, firstDowns: 0, turnovers: 0, sacksAllowed: 0, sackYards: 0, sacksMade: 0, interceptions: 0, redZoneTrips: 0, redZoneScores: 0, explosivePlays: 0, success: 0, fieldGoalsMade: 0, fieldGoalsAttempted: 0, extraPointsMade: 0, extraPointsAttempted: 0, punts: 0, puntYards: 0, kickReturns: 0, kickReturnYards: 0, puntReturns: 0, puntReturnYards: 0 },
    away: { plays: 0, passAtt: 0, passComp: 0, passYd: 0, passTD: 0, rushAtt: 0, rushYd: 0, rushTD: 0, firstDowns: 0, turnovers: 0, sacksAllowed: 0, sackYards: 0, sacksMade: 0, interceptions: 0, redZoneTrips: 0, redZoneScores: 0, explosivePlays: 0, success: 0, fieldGoalsMade: 0, fieldGoalsAttempted: 0, extraPointsMade: 0, extraPointsAttempted: 0, punts: 0, puntYards: 0, kickReturns: 0, kickReturnYards: 0, puntReturns: 0, puntReturnYards: 0 },
  };

  // ── Per-drive tracking (powers driveSummary / the drive chart UI) ──────────
  const driveSummary: DriveSummaryItem[] = [];
  let driveNo = 0;
  let curDrive = { team: state.possession, plays: 0, yards: 0, seconds: 0 };
  const closeDrive = (result: DriveResult) => {
    driveNo += 1;
    driveSummary.push({
      drive: driveNo,
      team: curDrive.team,
      result,
      yards: curDrive.yards,
      plays: curDrive.plays,
      topSeconds: curDrive.seconds,
    });
    curDrive = { team: state.possession, plays: 0, yards: 0, seconds: 0 };
  };

  // Late-game scoring floor: NFL shutouts are vanishingly rare (<0.5% of games
  // since 1990), so a team still scoreless at the final whistle is credited a
  // late FG. Applied only at the end of regulation so the floor lifts the
  // 0-point tail without compressing overall score variance.
  const shutoutFloorApplied = { home: false, away: false };
  const applyShutoutFloor = (team: 'home' | 'away') => {
    if ((team === 'home' ? state.homeScore : state.awayScore) !== 0) return;
    if (team === 'home') state.homeScore += 3;
    else state.awayScore += 3;
    quarterScores[team][3] += 3;
    shutoutFloorApplied[team] = true;
    const teamStats = team === 'home' ? stats.home : stats.away;
    teamStats.fieldGoalsAttempted += 1;
    teamStats.fieldGoalsMade += 1;
    pushDigest(digest, { quarter: 4, clockSec: state.clockSec, team, type: 'field_goal', text: `Late FG — ${team === 'home' ? 'Home' : 'Away'} avoids shutout.` }, state);
  };

  // ── Overtime ────────────────────────────────────────────────────────────────
  // Phase context (regular season vs playoff) is not available in this payload,
  // so the safe default is applied: EVERY tie is resolved in OT — sudden death,
  // first lead wins. Downstream code (advancePlayoffBracket, Super Bowl
  // announcement) silently treats homeScore >= awayScore as a home win, so a
  // tied final from this engine would crown a winner the box score contradicts.
  // Regular-season ties can be reintroduced only once that worker logic is
  // phase-aware (out of scope here — see audit at 9e5de0a).
  const MAX_OT_PERIODS = 4;
  const OT_PERIOD_SECONDS = 600;
  let regulationTied = false;
  let otPeriods = 0;
  let otDecidedBy: 'score' | 'deadlock_fg' | null = null;
  const startOvertimePeriod = () => {
    otPeriods += 1;
    state.quarter += 1;
    state.clockSec = OT_PERIOD_SECONDS;
    quarterScores.home.push(0);
    quarterScores.away.push(0);
    // Seeded coin toss for first OT possession; fresh drive from the 25.
    state.possession = rng() <= 0.5 ? 'home' : 'away';
    state.down = 1;
    state.distance = 10;
    state.yardLine = 25;
    if (curDrive.plays > 0) closeDrive('Downs');
    else curDrive = { team: state.possession, plays: 0, yards: 0, seconds: 0 };
    pushDigest(digest, { quarter: state.quarter, clockSec: state.clockSec, team: 'neutral', type: 'overtime', text: `Tied after ${state.quarter - 1 === 4 ? 'regulation' : 'overtime'} — OT period ${otPeriods} begins.` }, state);
  };

  // Shared end-of-period transition. Returns true when the game is over.
  // At the end of Q4 the shutout floor is applied BEFORE the tie check, so a
  // floored 3-3 (or a 3-0 kneel-out floored to 3-3) goes to OT instead of
  // ending tied or being re-tied after the fact.
  const handlePeriodEnd = (): boolean => {
    if (state.quarter < 4) {
      if (state.quarter === 2) {
        // Halftime: the unfinished first-half drive simply ends (no fabricated
        // driveSummary row); the other team receives at the 25.
        state.possession = openingPossession === 'home' ? 'away' : 'home';
        state.down = 1;
        state.distance = 10;
        state.yardLine = 25;
        curDrive = { team: state.possession, plays: 0, yards: 0, seconds: 0 };
      }
      state.quarter += 1;
      state.clockSec = 900;
      return false;
    }
    if (state.quarter === 4) {
      applyShutoutFloor('home');
      applyShutoutFloor('away');
      regulationTied = state.homeScore === state.awayScore;
    }
    if (state.homeScore !== state.awayScore) return true;
    if (otPeriods >= MAX_OT_PERIODS) return true;
    startOvertimePeriod();
    return false;
  };

  // Shared post-play bookkeeping for scrimmage snaps and pre-snap kicks.
  // Returns true when the game is over.
  const finishPlay = (prevLead: number): boolean => {
    const nextLead = state.homeScore - state.awayScore;
    if ((prevLead <= 0 && nextLead > 0) || (prevLead >= 0 && nextLead < 0)) {
      pushDigest(digest, { quarter: state.quarter, clockSec: state.clockSec, team: 'neutral', type: 'lead_change', text: 'Lead changed hands.' }, state);
    }

    if (state.quarter === 4 && state.clockSec <= 120 && Math.abs(nextLead) <= 8 && Math.abs(prevLead - nextLead) >= 3) {
      pushDigest(digest, { quarter: state.quarter, clockSec: state.clockSec, team: 'neutral', type: 'swing', text: 'Late-game swing tightened the finish.' }, state);
    }

    // Sudden-death overtime: OT periods start level, so the first lead wins.
    if (state.quarter > 4 && state.homeScore !== state.awayScore) {
      const otWinner = state.homeScore > state.awayScore ? 'home' : 'away';
      otDecidedBy = 'score';
      pushDigest(digest, { quarter: state.quarter, clockSec: state.clockSec, team: otWinner, type: 'overtime', text: `OT — ${otWinner === 'home' ? 'Home' : 'Away'} wins in overtime.` }, state);
      return true;
    }

    return state.clockSec <= 0 && handlePeriodEnd();
  };

  // Hard play-cap safety: regulation budget plus one period's worth per OT.
  const playCap = () => 184 + otPeriods * 46;

  while ((stats.home.plays + stats.away.plays) < playCap()) {
    const offenseLead = state.possession === 'home'
      ? state.homeScore - state.awayScore
      : state.awayScore - state.homeScore;
    // Victory-formation kneel: protecting a multi-score lead late, burn the clock.
    const kneel = offenseLead >= 3 && state.quarter >= 4 && state.clockSec < 60 && state.down === 1;
    if (kneel) {
      const offStats = state.possession === 'home' ? stats.home : stats.away;
      offStats.plays += 1;
      offStats.rushAtt += 1;
      offStats.rushYd += -1;
      ledgers[state.possession].credit({ type: 'rush', runnerId: String(units[state.possession].qb.id), yards: -1 });
      curDrive.plays += 1;
      curDrive.yards += -1;
      curDrive.seconds += 40;
      state.clockSec = Math.max(0, state.clockSec - 40);
      state.down = Math.min(4, state.down + 1);
      state.distance += 1;
      if (state.clockSec <= 0) {
        if (handlePeriodEnd()) break;
      }
      continue;
    }

    // No-huddle: trailing offense inside two minutes hurries to save clock.
    const noHuddle = offenseLead < 0 && state.quarter >= 4 && state.clockSec <= 120;

    // Pre-snap 4th-down call: punts and field goals replace the snap (0 s kick clock).
    if (state.down === 4) {
      const fourthDownChoice = decideRichFourthDown({
        quarter: state.quarter,
        clockSec: state.clockSec,
        scoreDiff: offenseLead,
        distance: state.distance,
        yardLine: state.yardLine,
      });
      if (fourthDownChoice !== 'go') {
        const kickingTeam = state.possession;
        const receivingTeam = kickingTeam === 'home' ? 'away' : 'home';
        const kickingStats = stats[kickingTeam];
        const receivingStats = stats[receivingTeam];
        const kickingPlayers = kickingTeam === 'home' ? homePlayers : awayPlayers;
        const prevLeadBeforeKick = state.homeScore - state.awayScore;
        const lineOfScrimmage = state.yardLine;
        let result: DriveResult;
        if (fourthDownChoice === 'field_goal') {
          kickingStats.fieldGoalsAttempted += 1;
          const made = rng() <= fieldGoalMakeProbability(fieldGoalDistance(lineOfScrimmage));
          if (made) {
            kickingStats.fieldGoalsMade += 1;
            if (kickingTeam === 'home') state.homeScore += 3;
            else state.awayScore += 3;
            quarterScores[kickingTeam][Math.max(0, state.quarter - 1)] += 3;
            if (lineOfScrimmage >= 80) kickingStats.redZoneScores += 1;
            pushDigest(digest, { quarter: state.quarter, clockSec: state.clockSec, team: kickingTeam, type: 'field_goal', text: `${kickingTeam === 'home' ? 'Home' : 'Away'} cashes in a field goal.` }, state);
          }
          state.yardLine = made ? 25 : missedFieldGoalYardLine(lineOfScrimmage);
          result = made ? 'FG' : 'MissedFG';
        } else {
          const punter = kickingPlayers.find((p) => p.pos === 'P');
          const punt = resolvePuntPlacement(lineOfScrimmage, punter?.ovr, rng);
          kickingStats.punts += 1;
          kickingStats.puntYards += punt.grossYards;
          if (punt.returned) {
            receivingStats.puntReturns += 1;
            receivingStats.puntReturnYards += punt.returnYards;
          }
          state.yardLine = punt.receivingYardLine;
          result = 'Punt';
        }
        state.possession = receivingTeam;
        state.down = 1;
        state.distance = 10;
        closeDrive(result);
        if (finishPlay(prevLeadBeforeKick)) break;
        continue;
      }
    }

    const offense = state.possession === 'home' ? payload.homeOffense : payload.awayOffense;
    const defense = state.possession === 'home' ? payload.awayDefense : payload.homeDefense;
    const offenseStats = state.possession === 'home' ? stats.home : stats.away;
    const defenseStats = state.possession === 'home' ? stats.away : stats.home;
    const prevLead = state.homeScore - state.awayScore;
    const wasRedZone = state.yardLine >= 80;
    const wasFourthDown = state.down === 4;

    const offensePrep = state.possession === 'home' ? homePrep : awayPrep;
    const defensePrep = state.possession === 'home' ? awayPrep : homePrep;
    const playType = getPlayType(state, rng, offensePrep);
    const offensePlayers = state.possession === 'home' ? homePlayers : awayPlayers;
    const defensePlayers = state.possession === 'home' ? awayPlayers : homePlayers;
    const defenderRows = COVERAGE_WORKLOAD_ROWS;
    const blockerRows = BLOCKING_WORKLOAD_ROWS;
    const passRusherRows = PASS_RUSH_WORKLOAD_ROWS;
    const offenseUnit = units[state.possession];
    const target = playType === 'pass'
      ? offenseUnit.receivers[chooseWeightedIndex(offenseUnit.receiverWeights, rng)] ?? offenseUnit.receivers[0] ?? null
      : null;
    const defender = playType === 'pass' ? pickWeightedPlayer(simWorkloadPool(defensePlayers, defenderRows, workloadCache, workloadPoolCache), rng, (player) => applyMoraleToEffectiveOvr(player.ovr ?? 70, player) + (resolveSimWorkloadRow(player, defenderRows, workloadCache)?.key === 'CB' ? 10 : 6), defenderRows, workloadCache) : null;
    const blocker = pickWeightedPlayer(simWorkloadPool(offensePlayers, blockerRows, workloadCache, workloadPoolCache), rng, (player) => applyMoraleToEffectiveOvr(player.ovr ?? 70, player) + (resolveSimWorkloadRow(player, blockerRows, workloadCache)?.key === 'QB' ? -10 : 0), blockerRows, workloadCache);
    const rusher = pickWeightedPlayer(simWorkloadPool(defensePlayers, passRusherRows, workloadCache, workloadPoolCache), rng, (player) => applyMoraleToEffectiveOvr(player.ovr ?? 70, player) + (resolveSimWorkloadRow(player, passRusherRows, workloadCache)?.key === 'EDGE' ? 12 : 6), passRusherRows, workloadCache);
    const tunedOffense = applyPrepToOffenseAttributes(offense, offensePrep, playType, state.yardLine >= 80);
    const fatigueBaseline = (stats.home.plays + stats.away.plays) / 220;
    const result = resolveMatchup(tunedOffense, defense, {
      down: state.down,
      distance: state.distance,
      yardLine: state.yardLine,
      quarter: state.quarter,
      clockSec: state.clockSec,
      weather: payload.weather,
      normalizationConstant: state.normalizationConstant,
      schemeExecutionDelta: state.possession === 'home' ? homeSchemeDelta : awaySchemeDelta,
      schemeRunDelta: state.possession === 'home' ? homeRunSchemeDelta : awayRunSchemeDelta,
      passLeanCounterDelta: offensePrep.passLeanCounterDelta ?? 0,
      runLeanCounterDelta: offensePrep.runLeanCounterDelta ?? 0,
      formBias: state.possession === 'home' ? homeFormBias : awayFormBias,
      fatigueFactor: clamp(fatigueBaseline - offensePrep.fatigueDisciplineDelta * 0.35, 0, 0.95),
      playType,
      targetId: target?.id != null ? String(target.id) : undefined,
      defenderId: defender?.id != null ? String(defender.id) : undefined,
      blockerId: blocker?.id != null ? String(blocker.id) : undefined,
      rusherId: rusher?.id != null ? String(rusher.id) : undefined,
      pressureOpportunityDelta: defensePrep.blitzPressureDelta ?? 0,
      coverageExposureDelta: defensePrep.blitzCoverageExposureDelta ?? 0,
      explosiveRiskDelta: defensePrep.blitzExplosiveRiskDelta ?? 0,
      redZoneCompression: RICH_RED_ZONE_COMPRESSION,
    }, rng);

    offenseStats.plays += 1;
    const sack = playType === 'pass' && result.isSack && result.turnoverType !== 'interception';
    const complete = playType === 'pass' && result.success && !sack && result.turnoverType !== 'interception';
    const touchdown = !result.turnover && result.nextYardLine >= 100;
    const gain = Math.min(result.yardsGained, 100 - state.yardLine) + 0;
    const unit = units[state.possession];
    if (playType === 'pass') {
      ledgers[state.possession].credit({ type: 'pass', passerId: String(unit.qb.id), targetId: target?.id == null ? undefined : String(target.id),
        yards: gain, complete, sack, interception: result.turnoverType === 'interception', touchdown,
        fumbleLost: result.turnoverType === 'fumble' });
    } else {
      const runner = unit.runners[chooseWeightedIndex(unit.runnerWeights, usageRng)];
      ledgers[state.possession].credit({ type: 'rush', runnerId: String(runner.id), yards: gain, touchdown, fumbleLost: result.turnoverType === 'fumble' });
    }
    // Team offense and player offense share the same credited event counters.
    Object.assign(offenseStats, ledgers[state.possession].totals);

    reasonMap.set(result.reason, (reasonMap.get(result.reason) ?? 0) + 1);
    if (result.success) offenseStats.success += 1;
    if (result.firstDown) offenseStats.firstDowns += 1;
    if (sack) {
      defenseStats.sacksMade += 1;
      pushDigest(digest, { quarter: state.quarter, clockSec: state.clockSec, team: state.possession === 'home' ? 'away' : 'home', type: 'sack', text: `${state.possession === 'home' ? 'Away' : 'Home'} defense generated a drive-killing sack.` }, state);
    }

    for (const event of result.attributionEvents ?? []) {
      if (!event.playerId) continue;
      if (!sack && ['SACK_ALLOWED', 'SACK_MADE'].includes(event.type)) continue;
      if (event.type === 'DROP' && !sack && result.turnoverType !== 'interception' && target) {
        ledgers[state.possession].creditDrop(String(target.id));
      }
      if (result.turnoverType === 'interception' && event.type === 'DROP') continue;
      if (sack && ['TARGET', 'COVERAGE_TARGET', 'DROP'].includes(event.type)) continue;
      if (!complete && ['RECEPTION_ALLOWED', 'COVERAGE_COMPLETION_ALLOWED'].includes(event.type)) continue;
      const prev = advancedAttribution.get(event.playerId) ?? {
        targets: 0,
        receptionsAllowed: 0,
        coverageTargets: 0,
        coverageCompletionsAllowed: 0,
        drops: 0,
        battedPasses: 0,
        sacksAllowed: 0,
        sacksMade: 0,
      };
      switch (event.type) {
        case 'TARGET': prev.targets += 1; break;
        case 'RECEPTION_ALLOWED': prev.receptionsAllowed += 1; break;
        case 'COVERAGE_TARGET': prev.coverageTargets += 1; break;
        case 'COVERAGE_COMPLETION_ALLOWED': prev.coverageCompletionsAllowed += 1; break;
        case 'DROP': prev.drops += 1; break;
        case 'BATTED_PASS': prev.battedPasses += 1; break;
        case 'SACK_ALLOWED': prev.sacksAllowed += 1; break;
        case 'SACK_MADE': prev.sacksMade += 1; break;
      }
      advancedAttribution.set(event.playerId, prev);
    }

    if (Math.abs(result.yardsGained) >= 20 && result.yardsGained > 0) {
      offenseStats.explosivePlays += 1;
      pushDigest(digest, { quarter: state.quarter, clockSec: state.clockSec, team: state.possession, type: 'explosive_play', text: `${state.possession === 'home' ? 'Home' : 'Away'} offense popped an explosive ${result.playType} play.` }, state);
    }

    const priorQuarter = state.quarter;
    const clockElapsed = noHuddle ? Math.round(result.clockElapsedSec * 0.45) : result.clockElapsedSec;
    state.clockSec = Math.max(0, state.clockSec - clockElapsed);
    curDrive.plays += 1;
    curDrive.yards += result.nextYardLine - state.yardLine;
    curDrive.seconds += clockElapsed;

    if (result.turnover) {
      offenseStats.turnovers += 1;
      if (result.turnoverType === 'interception') defenseStats.interceptions += 1;
      pushDigest(digest, { quarter: state.quarter, clockSec: state.clockSec, team: state.possession === 'home' ? 'away' : 'home', type: 'turnover', text: `${result.turnoverType === 'interception' ? 'Interception' : 'Fumble'} flips possession.` }, state);
      state.possession = state.possession === 'home' ? 'away' : 'home';
      state.down = 1;
      state.distance = 10;
      state.yardLine = clamp(100 - result.nextYardLine, 20, 85);
      closeDrive(result.turnoverType === 'interception' ? 'INT' : 'Fumble');
    } else if (result.nextYardLine >= 100) {
      // Touchdown (+6). Then choose XP vs two-point try via the late-game table.
      const scorerScore = state.possession === 'home' ? state.homeScore : state.awayScore;
      const oppScore = state.possession === 'home' ? state.awayScore : state.homeScore;
      const leadAfterTd = (scorerScore + 6) - oppScore;
      const twoPointDecision = decideLateGameSequence({
        quarter: state.quarter, clockSeconds: state.clockSec, scoreDiff: leadAfterTd,
        down: 1, distance: 2, yardLine: 98, timeouts: 3,
      });
      let pointsScored = 6;
      if (twoPointDecision.goForTwo) {
        const twoPtProb = clamp(0.46 + (offenseScoreEdge(offense, defense)) / 600, 0.32, 0.62);
        if (rng() <= twoPtProb) pointsScored += 2;
      } else {
        pointsScored += 1; // extra point (modeled as automatic)
        offenseStats.extraPointsMade += 1;
        offenseStats.extraPointsAttempted += 1;
      }
      if (state.possession === 'home') {
        state.homeScore += pointsScored;
        quarterScores.home[Math.max(0, priorQuarter - 1)] += pointsScored;
      } else {
        state.awayScore += pointsScored;
        quarterScores.away[Math.max(0, priorQuarter - 1)] += pointsScored;
      }

      const returnStats = state.possession === 'home' ? stats.away : stats.home;
      returnStats.kickReturns += 1;
      returnStats.kickReturnYards += Math.max(12, Math.round(18 + rng() * 18));
      if (wasRedZone) offenseStats.redZoneScores += 1;
      pushDigest(digest, { quarter: state.quarter, clockSec: state.clockSec, team: state.possession, type: 'touchdown', text: `${state.possession === 'home' ? 'Home' : 'Away'} offense finished the drive with a touchdown.` }, state);
      state.possession = state.possession === 'home' ? 'away' : 'home';
      state.down = 1;
      state.distance = 10;
      state.yardLine = 25;
      closeDrive('TD');
    } else if (wasFourthDown && !result.firstDown) {
      // A snapped 4th down that falls short is a turnover on downs at the spot
      // (never a repeated 4th down; kicks are decided before the snap).
      state.possession = state.possession === 'home' ? 'away' : 'home';
      state.down = 1;
      state.distance = 10;
      state.yardLine = clamp(100 - result.nextYardLine, 1, 99);
      closeDrive('Downs');
    } else {
      state.down = result.nextDown;
      state.distance = result.nextDistance;
      state.yardLine = result.nextYardLine;
    }

    if (wasRedZone && result.nextYardLine < 80) {
      offenseStats.redZoneTrips += 1;
    }

    if (finishPlay(prevLead)) break;
  }

  // Covers exits that never reach a Q4 clock expiry (play-cap safety valve);
  // no-ops when the floor already ran inside handlePeriodEnd.
  applyShutoutFloor('home');
  applyShutoutFloor('away');

  // Deadlock fallback: only reachable when the play cap tripped or all capped
  // OT periods ended level. Seeded, deterministic walk-off FG — never an
  // OVR-based award — with an explicit digest event. Guarantees a non-tied
  // final score (downstream playoff code cannot represent ties).
  if (state.homeScore === state.awayScore) {
    if (otPeriods === 0) regulationTied = true;
    const fallbackWinner: 'home' | 'away' = rng() <= 0.5 ? 'home' : 'away';
    if (fallbackWinner === 'home') state.homeScore += 3;
    else state.awayScore += 3;
    quarterScores[fallbackWinner][quarterScores[fallbackWinner].length - 1] += 3;
    const fallbackStats = fallbackWinner === 'home' ? stats.home : stats.away;
    fallbackStats.fieldGoalsAttempted += 1;
    fallbackStats.fieldGoalsMade += 1;
    otDecidedBy = 'deadlock_fg';
    pushDigest(digest, { quarter: state.quarter, clockSec: 0, team: fallbackWinner, type: 'field_goal', text: `Walk-off FG — ${fallbackWinner === 'home' ? 'Home' : 'Away'} ends the deadlock.` }, state);
    pushDigest(digest, { quarter: state.quarter, clockSec: 0, team: fallbackWinner, type: 'overtime', text: `OT — ${fallbackWinner === 'home' ? 'Home' : 'Away'} wins in overtime (seeded deadlock resolution).` }, state);
  }

  pushDigest(digest, { quarter: Math.max(4, state.quarter), clockSec: 0, team: 'neutral', type: 'final_takeaway', text: `${state.homeScore === state.awayScore ? 'Game ends level' : `${state.homeScore > state.awayScore ? 'Home' : 'Away'} closes it out`} in a ${Math.abs(state.homeScore - state.awayScore)}-point game.` }, state);

  const topReasons = [...reasonMap.entries()].sort((a, b) => b[1] - a[1]).map(([reason]) => reason).slice(0, 2);

  const buildTeamLine = (s: typeof stats.home): TeamStatLine => {
    const totalYards = s.passYd + s.rushYd - s.sackYards;
    return {
      plays: s.plays,
      firstDowns: s.firstDowns,
      passAtt: s.passAtt,
      passComp: s.passComp,
      passYd: s.passYd,
      passYards: s.passYd,
      passTD: s.passTD,
      rushAtt: s.rushAtt,
      rushYd: s.rushYd,
      rushYards: s.rushYd,
      rushTD: s.rushTD,
      totalYards,
      sackYards: s.sackYards,
      netPassYards: s.passYd - s.sackYards,
      yardsPerPlay: Number((totalYards / Math.max(1, s.plays)).toFixed(2)),
      turnovers: s.turnovers,
      sacksAllowed: s.sacksAllowed,
      sacksMade: s.sacksMade,
      interceptions: s.interceptions,
      redZoneTrips: s.redZoneTrips,
      redZoneScores: s.redZoneScores,
      explosivePlays: s.explosivePlays,
      successRate: Number((s.success / Math.max(1, s.plays)).toFixed(3)),
      fieldGoalsMade: s.fieldGoalsMade,
      fieldGoalsAttempted: s.fieldGoalsAttempted,
      extraPointsMade: s.extraPointsMade,
      extraPointsAttempted: s.extraPointsAttempted,
      punts: s.punts,
      puntYards: s.puntYards,
      kickReturns: s.kickReturns,
      kickReturnYards: s.kickReturnYards,
      puntReturns: s.puntReturns,
      puntReturnYards: s.puntReturnYards,
    };
  };

  const homeTeamLine = buildTeamLine(stats.home);
  const awayTeamLine = buildTeamLine(stats.away);

  const allocatePlayers = (players: SimPlayerRef[], offense: TeamStatLine, defense: TeamStatLine, rngFn: () => number, credited: Record<string, Record<string, number>>) => {
    const passRusherRows = PASS_RUSH_WORKLOAD_ROWS;
    const coverageRows = COVERAGE_WORKLOAD_ROWS;
    const defensiveRows = DEFENSIVE_WORKLOAD_ROWS;
    const sackers = simWorkloadPool(players, passRusherRows, workloadCache, workloadPoolCache).sort(compareSimPlayersByDepth(passRusherRows, workloadCache));
    const ballhawks = simWorkloadPool(players, coverageRows, workloadCache, workloadPoolCache).sort(compareSimPlayersByDepth(coverageRows, workloadCache));

    const statsById: Record<string, Record<string, number>> = Object.assign(Object.create(null), Object.fromEntries(Object.entries(credited).map(([id, line]) => [id, { ...line }])));
    const put = (id: string, patch: Record<string, number>) => {
      statsById[id] = { ...(statsById[id] ?? {}), ...patch };
    };

    for (const line of Object.values(statsById)) {
      if (line.dropbacks) line.passerRating = buildQbRating(line.passComp ?? 0, line.passAtt ?? 0, line.passYd ?? 0, line.passTD ?? 0, line.interceptions ?? 0);
    }

    const sackPool = sackers.length ? sackers : players.slice(0, 4);
    const sackParts = distributeTotal(defense.sacksMade, sackPool, rngFn, (p) => {
      const rowKey = resolveSimWorkloadRow(p, passRusherRows, workloadCache)?.key;
      return (rowKey === 'EDGE' ? 2.8 : rowKey === 'IDL' ? 2.3 : 1.5) + (p.ovr ?? 70) / 70;
    }, passRusherRows, workloadCache);
    for (let i = 0; i < sackPool.length; i += 1) {
      const pid = String(sackPool[i].id);
      put(pid, { sacks: (statsById[pid]?.sacks ?? 0) + sackParts[i] });
    }

    const intPool = ballhawks.length ? ballhawks : players.filter((p) => !statsById[String(p.id)]?.dropbacks).slice(0, 4);
    const intParts = distributeTotal(defense.interceptions, intPool, rngFn, (p) => (['CB', 'S'].includes(resolveSimWorkloadRow(p, coverageRows, workloadCache)?.key ?? '') ? 2.3 : 1.2) + (p.ovr ?? 70) / 90, coverageRows, workloadCache);
    for (let i = 0; i < intPool.length; i += 1) {
      const pid = String(intPool[i].id);
      put(pid, { interceptions: (statsById[pid]?.interceptions ?? 0) + intParts[i] });
    }

    const tacklerPool = simWorkloadPool(players, defensiveRows, workloadCache, workloadPoolCache);
    const defensePool = tacklerPool.length ? tacklerPool : players.slice(0, 6);
    const tackleTotal = Math.max(38, Math.round(defense.plays * 0.82));
    const tackleParts = distributeTotal(tackleTotal, defensePool, rngFn, (p) => {
      const rowKey = resolveSimWorkloadRow(p, defensiveRows, workloadCache)?.key;
      return (rowKey === 'LB' ? 2.6 : rowKey === 'S' ? 2.1 : rowKey === 'CB' ? 1.5 : 1.2) + (p.ovr ?? 70) / 80;
    }, defensiveRows, workloadCache);
    const tflParts = distributeTotal(Math.max(0, Math.round(defense.rushAtt * 0.09)), defensePool, rngFn, (p) => (['EDGE', 'IDL', 'LB'].includes(resolveSimWorkloadRow(p, defensiveRows, workloadCache)?.key ?? '') ? 2.2 : 0.7) + (p.ovr ?? 70) / 90, defensiveRows, workloadCache);
    const pdParts = distributeTotal(Math.max(0, Math.round(defense.passAtt * 0.16)), intPool, rngFn, (p) => (['CB', 'S'].includes(resolveSimWorkloadRow(p, coverageRows, workloadCache)?.key ?? '') ? 2.2 : 0.9) + (p.ovr ?? 70) / 90, coverageRows, workloadCache);
    const ffParts = distributeTotal(defense.turnovers, defensePool, rngFn, (p) => (['EDGE', 'IDL', 'LB'].includes(resolveSimWorkloadRow(p, defensiveRows, workloadCache)?.key ?? '') ? 1.9 : 1.1) + (p.ovr ?? 70) / 90, defensiveRows, workloadCache);
    const frParts = distributeTotal(Math.max(0, defense.turnovers - defense.interceptions), defensePool, rngFn, (p) => 1 + (p.ovr ?? 70) / 100, defensiveRows, workloadCache);
    for (let i = 0; i < defensePool.length; i += 1) {
      const pid = String(defensePool[i].id);
      addStats(statsById[pid] ?? (statsById[pid] = {}), {
        tackles: tackleParts[i] ?? 0,
        tfl: tflParts[i] ?? 0,
        tacklesForLoss: tflParts[i] ?? 0,
        forcedFumbles: ffParts[i] ?? 0,
        fumbleRecoveries: frParts[i] ?? 0,
      });
    }
    for (let i = 0; i < intPool.length; i += 1) {
      const pid = String(intPool[i].id);
      addStats(statsById[pid] ?? (statsById[pid] = {}), {
        passesDefended: pdParts[i] ?? 0,
      });
    }

    const kicker = players.find((p) => p.pos === 'K');
    if (kicker) {
      const pid = String(kicker.id);
      put(pid, {
        fieldGoalsMade: offense.fieldGoalsMade,
        fieldGoalsAttempted: offense.fieldGoalsAttempted,
        extraPointsMade: offense.extraPointsMade,
        extraPointsAttempted: offense.extraPointsAttempted,
        fieldGoalPct: offense.fieldGoalsAttempted > 0 ? Number(((offense.fieldGoalsMade / offense.fieldGoalsAttempted) * 100).toFixed(1)) : 0,
        points: offense.fieldGoalsMade * 3 + offense.extraPointsMade,
      });
    }

    const punter = players.find((p) => p.pos === 'P');
    if (punter) {
      const pid = String(punter.id);
      put(pid, {
        punts: offense.punts,
        puntYards: offense.puntYards,
        puntAvg: offense.punts > 0 ? Number((offense.puntYards / offense.punts).toFixed(1)) : 0,
        puntLong: offense.punts > 0 ? Math.max(34, Math.round(offense.puntYards / Math.max(1, offense.punts) + 8)) : 0,
      });
    }

    const returnerPool = players.filter((p) => ['WR', 'RB', 'CB', 'S'].includes(p.pos));
    const returner = returnerPool[0] ?? players[0];
    if (returner) {
      const pid = String(returner.id);
      addStats(statsById[pid] ?? (statsById[pid] = {}), {
        kickReturns: offense.kickReturns,
        kickReturnYards: offense.kickReturnYards,
        puntReturns: offense.puntReturns,
        puntReturnYards: offense.puntReturnYards,
      });
    }

    return toBoxScore(players, statsById);
  };

  const homeBox = allocatePlayers(homePlayers, homeTeamLine, awayTeamLine, rng, ledgers.home.players);
  const awayBox = allocatePlayers(awayPlayers, awayTeamLine, homeTeamLine, rng, ledgers.away.players);

  const playLogs = digest.slice(0, 20).map((event) => ({
    quarter: event.quarter,
    clockSec: event.clockSec,
    text: event.text,
    scoreHomeAfter: event.homeScore,
    scoreAwayAfter: event.awayScore,
  }));
  // Points per scoring event come from the digest's running score snapshots
  // (delta between consecutive scoring events), never from the event type:
  // touchdowns are worth 6, 7, or 8 depending on the XP / two-point outcome,
  // and a hardcoded 7 made summaries contradict the final score.
  let scoredHomeSoFar = 0;
  let scoredAwaySoFar = 0;
  const scoringSummary = digest
    .filter((event) => event.type === 'touchdown' || event.type === 'field_goal')
    .map((event, idx) => {
      const points = Math.max(0, (event.homeScore - scoredHomeSoFar) + (event.awayScore - scoredAwaySoFar));
      scoredHomeSoFar = event.homeScore;
      scoredAwaySoFar = event.awayScore;
      return {
        id: `score_${idx}`,
        quarter: event.quarter,
        clock: formatClock(event.clockSec),
        teamId: event.team === 'home' ? payload.homeTeamId : payload.awayTeamId,
        teamAbbr: event.team === 'home' ? 'Home' : 'Away',
        type: event.type === 'touchdown' ? 'Touchdown' : 'Field Goal',
        scoreType: event.type,
        points,
        text: event.text,
        scoreAfter: { home: event.homeScore, away: event.awayScore },
      };
    });

  const recapText = `${state.homeScore > state.awayScore ? 'Home' : 'Away'} wins ${Math.max(state.homeScore, state.awayScore)}-${Math.min(state.homeScore, state.awayScore)}. ${topReasons[0] ?? 'Balanced execution'} set the tone.`;

  const summary: RichGameSummary = {
    gameId: payload.gameId,
    homeTeamId: payload.homeTeamId,
    awayTeamId: payload.awayTeamId,
    gameDayUnits: payload.gameDayUnits,
    homeScore: state.homeScore,
    awayScore: state.awayScore,
    totalPlays: stats.home.plays + stats.away.plays,
    homePassYards: homeTeamLine.passYd,
    awayPassYards: awayTeamLine.passYd,
    homeSuccessRate: homeTeamLine.successRate,
    awaySuccessRate: awayTeamLine.successRate,
    normalizationConstant: state.normalizationConstant,
    topReason1: topReasons[0] ?? null,
    topReason2: topReasons[1] ?? null,
    quarterScores,
    driveSummary,
    teamStats: { home: homeTeamLine, away: awayTeamLine },
    boxScore: { home: homeBox, away: awayBox },
    playDigest: digest.slice(0, 12),
    scoringSummary,
    playLogs,
    summary: {
      storyline: recapText,
      headlineMoments: digest.slice(0, 3).map((event) => event.text),
    },
    recapText,
    regulationTied,
    overtime: { played: otPeriods > 0, periods: otPeriods, decidedBy: otDecidedBy },
    shutoutFloorApplied: { home: shutoutFloorApplied.home, away: shutoutFloorApplied.away },
    advancedAttribution: Object.fromEntries(advancedAttribution),
    simFactors: {
      home: {
        qbRating: buildQbRating(homeTeamLine.passComp, homeTeamLine.passAtt, homeTeamLine.passYd, homeTeamLine.passTD, awayTeamLine.interceptions),
        rushYpc: Number((homeTeamLine.rushYd / Math.max(1, homeTeamLine.rushAtt)).toFixed(2)),
        successRate: homeTeamLine.successRate,
        passRate: Number((homeTeamLine.passAtt / Math.max(1, homeTeamLine.plays)).toFixed(3)),
        defensiveBlitzFrequency: homePrep.blitzFrequency ?? 30,
        defensivePressureDelta: homePrep.blitzPressureDelta ?? 0,
        defensiveCoverageExposureDelta: homePrep.blitzCoverageExposureDelta ?? 0,
        defensiveExplosiveRiskDelta: homePrep.blitzExplosiveRiskDelta ?? 0,
      },
      away: {
        qbRating: buildQbRating(awayTeamLine.passComp, awayTeamLine.passAtt, awayTeamLine.passYd, awayTeamLine.passTD, homeTeamLine.interceptions),
        rushYpc: Number((awayTeamLine.rushYd / Math.max(1, awayTeamLine.rushAtt)).toFixed(2)),
        successRate: awayTeamLine.successRate,
        passRate: Number((awayTeamLine.passAtt / Math.max(1, awayTeamLine.plays)).toFixed(3)),
        defensiveBlitzFrequency: awayPrep.blitzFrequency ?? 30,
        defensivePressureDelta: awayPrep.blitzPressureDelta ?? 0,
        defensiveCoverageExposureDelta: awayPrep.blitzCoverageExposureDelta ?? 0,
        defensiveExplosiveRiskDelta: awayPrep.blitzExplosiveRiskDelta ?? 0,
      },
    },
  };

  if (payload.playerStatsStore != null && payload.year != null) {
    archiveGameStats(payload.playerStatsStore, summary, payload.year);
  }

  return summary;
}
