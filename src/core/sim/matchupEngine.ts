import { MAX_SCHEME_EXECUTION_DELTA, MAX_SCHEME_RUN_DELTA } from './schemeExecution.ts';
import { MAX_PASS_LEAN_PENALTY, MAX_RUN_LEAN_BONUS } from './gamePlanMultipliers.ts';
import type { AttributesV2 } from '../../types/player.ts';

export interface PlayContext {
  down: number;
  distance: number;
  yardLine: number;
  quarter: number;
  clockSec: number;
  weather?: 'clear' | 'rain' | 'snow' | 'wind';
  fatigueFactor?: number;
  /** Per-game offensive "form" swing (hot/cold day), added to the success input. */
  formBias?: number;
  /** Relative pass execution only; combined offense/defense context, applied once. */
  schemeExecutionDelta?: number;
  /** Relative run execution only (Smashmouth fit). */
  schemeRunDelta?: number;
  /** Run/Pass slider counterweights; each applies only to its own play type. */
  passLeanCounterDelta?: number;
  runLeanCounterDelta?: number;
  normalizationConstant?: number;
  playType?: 'pass' | 'run';
  targetId?: string;
  defenderId?: string;
  blockerId?: string;
  rusherId?: string;
  pressureOpportunityDelta?: number;
  coverageExposureDelta?: number;
  explosiveRiskDelta?: number;
  /**
   * Opt-in red-zone compression (default 0 = no effect). Inside the opponent 20
   * the defense defends a shorter field: success odds drop linearly with depth
   * (full value at the goal line, runs at 60% of the pass penalty). Success
   * probability only — yardage is never scaled.
   */
  redZoneCompression?: number;
}

export interface PlayAttributionEvent {
  type: 'TARGET' | 'RECEPTION_ALLOWED' | 'COVERAGE_TARGET' | 'COVERAGE_COMPLETION_ALLOWED' | 'DROP' | 'BATTED_PASS' | 'SACK_ALLOWED' | 'SACK_MADE';
  playerId?: string;
}

export interface PlayResult {
  success: boolean;
  successProbability: number;
  yardsGained: number;
  clockElapsedSec: number;
  nextDown: number;
  nextDistance: number;
  nextYardLine: number;
  reason: string;
  playType: 'pass' | 'run';
  turnover: boolean;
  turnoverType: 'interception' | 'fumble' | null;
  isSack: boolean;
  firstDown: boolean;
  attributionEvents?: PlayAttributionEvent[];
}

const OFFENSE_WEIGHTS: ReadonlyArray<[keyof AttributesV2, number]> = Object.freeze([
  ['throwAccuracyShort', 0.14],
  ['throwAccuracyDeep', 0.07],
  ['throwPower', 0.07],
  ['release', 0.1],
  ['routeRunning', 0.12],
  ['separation', 0.12],
  ['catchInTraffic', 0.09],
  ['ballTracking', 0.08],
  ['decisionMaking', 0.09],
  ['pocketPresence', 0.07],
  ['passBlockFootwork', 0.03],
  ['passBlockStrength', 0.02],
]);

const DEFENSE_WEIGHTS: ReadonlyArray<[keyof AttributesV2, number]> = Object.freeze([
  ['passRush', 0.3],
  ['pressCoverage', 0.36],
  ['zoneCoverage', 0.34],
]);

const RUN_OFFENSE_WEIGHTS: ReadonlyArray<[keyof AttributesV2, number]> = Object.freeze([
  ['decisionMaking', 0.18],
  ['pocketPresence', 0.08],
  ['passBlockStrength', 0.28],
  ['passBlockFootwork', 0.16],
  ['release', 0.04],
  ['routeRunning', 0.08],
  ['separation', 0.05],
  ['catchInTraffic', 0.06],
  ['ballTracking', 0.03],
  ['throwAccuracyShort', 0.02],
  ['throwAccuracyDeep', 0.01],
  ['throwPower', 0.01],
]);

const RUN_DEFENSE_WEIGHTS: ReadonlyArray<[keyof AttributesV2, number]> = Object.freeze([
  ['passRush', 0.58],
  ['pressCoverage', 0.17],
  ['zoneCoverage', 0.25],
]);

export const DEFAULT_NORMALIZATION_CONSTANT = 0.74;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function sigmoid(input: number): number {
  if (input <= -35) return 0;
  if (input >= 35) return 1;
  return 1 / (1 + Math.exp(-input));
}

function weightedScore(attributes: AttributesV2, weights: ReadonlyArray<[keyof AttributesV2, number]>): number {
  let total = 0;
  for (let i = 0; i < weights.length; i += 1) {
    const [key, weight] = weights[i];
    total += (attributes[key] ?? 50) * weight;
  }
  return total;
}

function weatherAdjustment(weather: PlayContext['weather']): number {
  switch (weather) {
    case 'rain':
      return -0.06;
    case 'snow':
      return -0.09;
    case 'wind':
      return -0.04;
    default:
      return 0;
  }
}

function explainWinningVector(offense: AttributesV2, defense: AttributesV2): string {
  const signals = [
    { label: 'Win on the Release', value: offense.release - defense.pressCoverage },
    { label: 'Route leverage over zone', value: offense.routeRunning - defense.zoneCoverage },
    { label: 'Pocket survived pressure', value: offense.passBlockFootwork - defense.passRush },
    { label: 'Ball tracked through contact', value: offense.ballTracking - defense.pressCoverage },
    { label: 'Decision beat disguise', value: offense.decisionMaking - defense.zoneCoverage },
  ];

  signals.sort((a, b) => b.value - a.value);
  return signals[0].label;
}

function estimateYards({
  successProb,
  offenseScore,
  defenseScore,
  playType,
  rng,
  explosiveRiskDelta = 0,
}: {
  successProb: number;
  offenseScore: number;
  defenseScore: number;
  playType: 'pass' | 'run';
  rng: () => number;
  explosiveRiskDelta?: number;
}): number {
  const delta = (offenseScore - defenseScore) / 100;
  // Yardage tuned to NFL norms: ~11–12 yds per completion, ~4.5 yds per carry.
  // (Was ~4 / ~1.5, which produced ~90 total yds/game and zero touchdowns.)
  const base = playType === 'pass'
    ? 12 + delta * 2.6 + clamp(explosiveRiskDelta, -0.02, 0.1) * 28
    : 6.8 + delta * 1.8;
  const volatility = (playType === 'pass' ? 9 : 6) * (0.5 + successProb);
  const sampled = base + (rng() - 0.5) * volatility;
  return Math.round(clamp(sampled, playType === 'pass' ? -8 : -5, playType === 'pass' ? 62 : 40));
}

function nextDownState(ctx: PlayContext, yardsGained: number): Pick<PlayResult, 'nextDown' | 'nextDistance' | 'nextYardLine'> {
  const nextYardLine = clamp(ctx.yardLine + yardsGained, 0, 100);
  const earnedFirstDown = yardsGained >= ctx.distance;

  if (nextYardLine >= 100) {
    // Reached the end zone. Surface nextYardLine === 100 so the orchestrator
    // can detect and score the touchdown (it owns the post-score kickoff reset).
    // (Previously reset to 75 here, which made the TD check unreachable.)
    return { nextDown: 1, nextDistance: 10, nextYardLine: 100 };
  }

  if (earnedFirstDown) {
    return { nextDown: 1, nextDistance: 10, nextYardLine };
  }

  return {
    nextDown: clamp(ctx.down + 1, 1, 4),
    nextDistance: clamp(ctx.distance - yardsGained, 1, 20),
    nextYardLine,
  };
}


function maybePushAttribution(events: PlayAttributionEvent[], event: PlayAttributionEvent['type'], playerId?: string) {
  if (!playerId) return;
  events.push({ type: event, playerId });
}

export function resolveMatchup(
  offense: AttributesV2,
  defense: AttributesV2,
  ctx: PlayContext,
  rng: () => number = Math.random,
): PlayResult {
  const playType = ctx.playType ?? 'pass';
  const normalization = clamp(ctx.normalizationConstant ?? DEFAULT_NORMALIZATION_CONSTANT, 0.35, 1.35);
  const offenseScore = weightedScore(offense, playType === 'pass' ? OFFENSE_WEIGHTS : RUN_OFFENSE_WEIGHTS);
  const defenseScore = weightedScore(defense, playType === 'pass' ? DEFENSE_WEIGHTS : RUN_DEFENSE_WEIGHTS);

  const matchupDelta = (offenseScore - defenseScore) / 100;
  const pressurePenalty = playType === 'pass'
    ? (defense.passRush - offense.passBlockFootwork) / 400
    : (defense.passRush - offense.passBlockStrength) / 520;
  const fatiguePenalty = clamp((ctx.fatigueFactor ?? 0) * 0.12, 0, 0.12);
  const downDistancePenalty = ctx.down >= 3
    ? Math.min(playType === 'pass' ? 0.06 : 0.08, Math.max(0, (ctx.distance - (playType === 'pass' ? 5 : 3)) * (playType === 'pass' ? 0.006 : 0.009)))
    : 0;

  // Base success tuned so completion rate lands near the NFL ~63–65% range
  // (was ~39%, which starved drives and prevented touchdowns entirely).
  const base = playType === 'pass' ? 0.62 : 0.54;
  // Talent gap influences success; per-game form (ctx.formBias) injects the
  // hot/cold-day variance that keeps favorites at a realistic ~70% win rate and
  // gives final scores NFL-like spread instead of grinding to the mean.
  const pressureOpportunity = playType === 'pass'
    ? clamp(ctx.pressureOpportunityDelta ?? 0, -0.06, 0.14) * Math.max(0.35, (defense.passRush ?? 50) / 75)
    : 0;
  const coverageExposure = playType === 'pass' ? clamp(ctx.coverageExposureDelta ?? 0, -0.04, 0.12) : 0;
  const redZoneDepth = ctx.yardLine >= 80 ? clamp((ctx.yardLine - 80) / 20, 0, 1) : 0;
  const redZonePenalty = clamp(ctx.redZoneCompression ?? 0, 0, 1) * redZoneDepth * (playType === 'pass' ? 1 : 0.6);
  const input = base + (matchupDelta * 2 * normalization) + (ctx.formBias ?? 0) - pressurePenalty - pressureOpportunity + coverageExposure - fatiguePenalty - downDistancePenalty + weatherAdjustment(ctx.weather) - redZonePenalty;
  const schemeDelta = playType === 'pass' && Number.isFinite(ctx.schemeExecutionDelta)
    ? clamp(ctx.schemeExecutionDelta ?? 0, -MAX_SCHEME_EXECUTION_DELTA, MAX_SCHEME_EXECUTION_DELTA) : 0;
  const runSchemeDelta = playType === 'run' && Number.isFinite(ctx.schemeRunDelta)
    ? clamp(ctx.schemeRunDelta ?? 0, -MAX_SCHEME_RUN_DELTA, MAX_SCHEME_RUN_DELTA) : 0;
  const rawLeanDelta = playType === 'pass' ? ctx.passLeanCounterDelta : ctx.runLeanCounterDelta;
  const leanDelta = Number.isFinite(rawLeanDelta)
    ? clamp(rawLeanDelta ?? 0, -MAX_PASS_LEAN_PENALTY, MAX_RUN_LEAN_BONUS) : 0;
  const successProbability = clamp(sigmoid(input) * (1 + schemeDelta + runSchemeDelta + leanDelta), 0.03, 0.97);

  const success = rng() <= successProbability;
  const sackProbability = playType === 'pass'
    ? clamp(0.03 + (defense.passRush - offense.passBlockFootwork) / 230 + (ctx.down >= 3 ? 0.02 : 0) + pressureOpportunity * 0.16, 0.01, 0.2)
    : clamp(0.005 + (defense.passRush - offense.passBlockStrength) / 450, 0.002, 0.06);
  const isSack = !success && rng() <= sackProbability;
  const yardsGained = success
    ? estimateYards({ successProb: successProbability, offenseScore, defenseScore, playType, rng, explosiveRiskDelta: ctx.explosiveRiskDelta })
    : (isSack
      ? -Math.round(clamp((defense.passRush - offense.pocketPresence) / 24, 1, 10))
      : -Math.round(clamp((defense.passRush - offense.passBlockStrength) / 36, 0, playType === 'pass' ? 4 : 3)));

  const turnoverProbability = playType === 'pass'
    ? clamp(0.01 + (defense.zoneCoverage - offense.decisionMaking) / 350 + (ctx.down >= 3 ? 0.01 : 0), 0.004, 0.09)
    : clamp(0.008 + (defense.passRush - offense.passBlockStrength) / 520, 0.003, 0.045);
  const turnover = rng() <= turnoverProbability;
  const turnoverType = turnover ? (playType === 'pass' && rng() <= 0.72 ? 'interception' : 'fumble') : null;

  // Snap cadence: the corrected ledger averaged only 58.2 plays/team-game.
  // A 20s base (previously 22s) restores volume with the same gain/success model.
  const clockElapsedSec = Math.round(clamp(20 + rng() * (playType === 'run' ? 20 : 16) + (success ? 2 : 0), 18, 45));
  const next = nextDownState(ctx, yardsGained);
  const attributionEvents: PlayAttributionEvent[] = [];
  if (playType === 'pass') {
    maybePushAttribution(attributionEvents, 'TARGET', ctx.targetId);
    maybePushAttribution(attributionEvents, 'COVERAGE_TARGET', ctx.defenderId);
    if (success) {
      maybePushAttribution(attributionEvents, 'RECEPTION_ALLOWED', ctx.targetId);
      maybePushAttribution(attributionEvents, 'COVERAGE_COMPLETION_ALLOWED', ctx.defenderId);
    } else if (!isSack) {
      if (rng() <= 0.34) {
        maybePushAttribution(attributionEvents, 'DROP', ctx.targetId);
      } else if (rng() <= 0.26) {
        maybePushAttribution(attributionEvents, 'BATTED_PASS', ctx.defenderId);
      }
    }
  }
  if (isSack) {
    maybePushAttribution(attributionEvents, 'SACK_ALLOWED', ctx.blockerId);
    maybePushAttribution(attributionEvents, 'SACK_MADE', ctx.rusherId);
  }

  return {
    success,
    successProbability,
    yardsGained,
    clockElapsedSec,
    reason: explainWinningVector(offense, defense),
    playType,
    turnover,
    turnoverType,
    isSack,
    firstDown: next.nextDown === 1 && next.nextDistance === 10 && next.nextYardLine < 100 && yardsGained >= ctx.distance,
    attributionEvents,
    ...next,
  };
}
