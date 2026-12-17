/**
 * Rich-simulator special-teams decisions (live rich engine only).
 *
 * Pure, RNG-free 4th-down decisioning plus pure field-goal and punt placement
 * helpers. The rich simulator decides BEFORE the snap, so punts and field goals
 * replace the 4th-down play instead of being attempted only after a failed snap.
 *
 * `clockManager.decideLateGameSequence` is intentionally untouched: it still
 * owns the go-for-two call and its legacy exports/tests. The legacy
 * `driveEngine.js` keeps its own inline 4th-down logic and never imports this.
 *
 * Yard lines are measured from the offense's own goal line (0..100).
 */

export type RichFourthDownChoice = 'go' | 'punt' | 'field_goal';

export interface RichFourthDownInput {
  quarter: number;
  clockSec: number;
  /** Offense score minus defense score. */
  scoreDiff: number;
  distance: number;
  yardLine: number;
}

/** Field-goal range: up to a 57-yard try, i.e. from the opponent 40 or closer. */
export const RICH_FG_MIN_YARD_LINE = 60;
/** Snap distance (7) plus end-zone depth (10). */
const FG_DISTANCE_OFFSET = 17;
/** Missed-field-goal possession is never worse than the receiving team's own 20. */
const MISSED_FG_MIN_YARD_LINE = 20;
const PUNT_TOUCHBACK_YARD_LINE = 20;

export function fieldGoalDistance(yardLine: number): number {
  return Math.max(0, 100 - yardLine) + FG_DISTANCE_OFFSET;
}

/**
 * Pre-snap 4th-down decision.
 * - Desperation (Q4 only): trailing with <=2:00 left, or trailing by 9+ with
 *   <=10:00 left, keeps the offense on the field unless a field goal ties or
 *   takes the lead.
 * - In field-goal range: kick, except 4th-and-1 (but a team leading inside the
 *   final 4:00 of Q4 always takes the points).
 * - Opponent territory outside range: go on 4th-and-2 or shorter, else punt.
 * - Own territory: go only on 4th-and-1 from the 40 or beyond, else punt.
 * Trailing-by-9 and leading-late rules never fire in Q1–Q3.
 */
export function decideRichFourthDown({ quarter, clockSec, scoreDiff, distance, yardLine }: RichFourthDownInput): RichFourthDownChoice {
  const fourthQuarterOrLater = quarter >= 4;
  const inFieldGoalRange = yardLine >= RICH_FG_MIN_YARD_LINE;
  const trailing = scoreDiff < 0;
  const leading = scoreDiff > 0;

  if (fourthQuarterOrLater && trailing && (clockSec <= 120 || (scoreDiff <= -9 && clockSec <= 600))) {
    return inFieldGoalRange && scoreDiff >= -3 ? 'field_goal' : 'go';
  }
  if (inFieldGoalRange) {
    const protectLateLead = fourthQuarterOrLater && leading && clockSec < 240;
    return distance <= 1 && !protectLateLead ? 'go' : 'field_goal';
  }
  if (yardLine >= 50) return distance <= 2 ? 'go' : 'punt';
  return distance <= 1 && yardLine >= 40 ? 'go' : 'punt';
}

/** Make probability by kick distance (NFL-like curve). */
export function fieldGoalMakeProbability(kickDistance: number): number {
  if (kickDistance < 30) return 0.985;
  if (kickDistance < 40) return 0.93;
  if (kickDistance < 50) return 0.82;
  if (kickDistance < 55) return 0.7;
  return 0.55;
}

/** Receiving team's yard line after a miss: the spot of the kick, minimum own 20. */
export function missedFieldGoalYardLine(kickingYardLine: number): number {
  return Math.max(MISSED_FG_MIN_YARD_LINE, 100 - (kickingYardLine - 7));
}

export interface PuntPlacement {
  grossYards: number;
  touchback: boolean;
  /** Coffin-corner kick downed short of the goal line. */
  downedInside: boolean;
  returned: boolean;
  returnYards: number;
  /** Receiving team's yard line (from its own goal line). */
  receivingYardLine: number;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * Punt placement from the punting team's line of scrimmage. Deterministic for a
 * given rng stream. Gross distance centres on 45 yards (±8) with a punter-rating
 * nudge of up to ±3; balls that reach the end zone are touchbacks at the 20,
 * except coffin-corner kicks from midfield or beyond, half of which are downed
 * between the receiver's 5 and 17. Live balls are returned 55% of the time for
 * 0–20 yards. The receiving team never takes over at the line of scrimmage.
 */
export function resolvePuntPlacement(puntingYardLine: number, punterOvr: number | undefined, rng: () => number): PuntPlacement {
  const punterNudge = clamp((Number(punterOvr ?? 70) - 70) / 5, -3, 3);
  const grossYards = Math.round(clamp(45 + punterNudge + (rng() - 0.5) * 16, 30, 62));
  const landing = puntingYardLine + grossYards;
  if (landing >= 100) {
    const downedInside = puntingYardLine >= 50 && rng() < 0.5;
    return {
      grossYards,
      touchback: !downedInside,
      downedInside,
      returned: false,
      returnYards: 0,
      receivingYardLine: downedInside ? Math.round(5 + rng() * 12) : PUNT_TOUCHBACK_YARD_LINE,
    };
  }
  const returned = rng() < 0.55;
  const returnYards = returned ? Math.round(rng() * 20) : 0;
  return {
    grossYards,
    touchback: false,
    downedInside: false,
    returned,
    returnYards,
    receivingYardLine: clamp(100 - landing + returnYards, 1, 99),
  };
}
