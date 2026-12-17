import { describe, it, expect, vi, afterEach } from 'vitest';
import * as matchup from '../matchupEngine.ts';
import { simulateRichGame, RICH_RED_ZONE_COMPRESSION } from '../richGameSimulator.ts';
import { mapOverallToAttributesV2 } from '../../migration/attributeMigrator.ts';
import {
  decideRichFourthDown,
  fieldGoalDistance,
  fieldGoalMakeProbability,
  missedFieldGoalYardLine,
  resolvePuntPlacement,
  RICH_FG_MIN_YARD_LINE,
} from '../richFourthDown.ts';

const seededRng = (seed: number) => {
  let t = seed >>> 0;
  return () => {
    t = (t + 0x6D2B79F5) | 0;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r ^= r + Math.imul(r ^ (r >>> 7), 61 | r);
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
};

const fourth = (over: Partial<Parameters<typeof decideRichFourthDown>[0]>) => decideRichFourthDown({
  quarter: 2, clockSec: 600, scoreDiff: 0, distance: 5, yardLine: 40, ...over,
});

describe('decideRichFourthDown (pure, pre-snap)', () => {
  it('punts in own territory, kicks in range, goes on short yardage', () => {
    expect(fourth({ yardLine: 30, distance: 5 })).toBe('punt');
    expect(fourth({ yardLine: 45, distance: 1 })).toBe('go');
    expect(fourth({ yardLine: 39, distance: 1 })).toBe('punt');
    expect(fourth({ yardLine: 55, distance: 2 })).toBe('go');
    expect(fourth({ yardLine: 55, distance: 3 })).toBe('punt');
    expect(fourth({ yardLine: RICH_FG_MIN_YARD_LINE - 1, distance: 6 })).toBe('punt');
    expect(fourth({ yardLine: RICH_FG_MIN_YARD_LINE, distance: 6 })).toBe('field_goal');
    expect(fourth({ yardLine: 85, distance: 4 })).toBe('field_goal');
    expect(fourth({ yardLine: 85, distance: 1 })).toBe('go');
  });

  it('never fires the trailing-by-9 "go" in Q1–Q3', () => {
    for (const quarter of [1, 2, 3]) {
      for (const clockSec of [900, 400, 100, 30]) {
        expect(fourth({ quarter, clockSec, scoreDiff: -14, yardLine: 30, distance: 6 })).toBe('punt');
        expect(fourth({ quarter, clockSec, scoreDiff: -21, yardLine: 70, distance: 6 })).toBe('field_goal');
      }
    }
  });

  it('applies the trailing-by-9 "go" in Q4 only', () => {
    expect(fourth({ quarter: 4, clockSec: 480, scoreDiff: -10, yardLine: 30, distance: 6 })).toBe('go');
    expect(fourth({ quarter: 4, clockSec: 480, scoreDiff: -10, yardLine: 70, distance: 6 })).toBe('go');
    // Early in Q4 a two-score deficit still punts.
    expect(fourth({ quarter: 4, clockSec: 800, scoreDiff: -10, yardLine: 30, distance: 6 })).toBe('punt');
  });

  it('keeps the leading-late field-goal rule out of Q1–Q3', () => {
    // Q2, leading, inside 4:00, 4th-and-1 in range: normal short-yardage go.
    expect(fourth({ quarter: 2, clockSec: 200, scoreDiff: 7, yardLine: 75, distance: 1 })).toBe('go');
    // Q4, leading, inside 4:00: take the points.
    expect(fourth({ quarter: 4, clockSec: 200, scoreDiff: 7, yardLine: 75, distance: 1 })).toBe('field_goal');
  });

  it('kicks to tie or take the lead late, otherwise stays on the field', () => {
    expect(fourth({ quarter: 4, clockSec: 60, scoreDiff: -2, yardLine: 70, distance: 7 })).toBe('field_goal');
    expect(fourth({ quarter: 4, clockSec: 60, scoreDiff: -3, yardLine: 70, distance: 7 })).toBe('field_goal');
    expect(fourth({ quarter: 4, clockSec: 60, scoreDiff: -5, yardLine: 70, distance: 7 })).toBe('go');
    expect(fourth({ quarter: 4, clockSec: 60, scoreDiff: -1, yardLine: 30, distance: 7 })).toBe('go');
  });
});

describe('field-goal distance curve and missed-FG spot', () => {
  it('measures kick distance from the line of scrimmage (+17)', () => {
    expect(fieldGoalDistance(RICH_FG_MIN_YARD_LINE)).toBe(57);
    expect(fieldGoalDistance(90)).toBe(27);
  });

  it('uses the approved distance curve and never increases with distance', () => {
    expect(fieldGoalMakeProbability(25)).toBe(0.985);
    expect(fieldGoalMakeProbability(35)).toBe(0.93);
    expect(fieldGoalMakeProbability(45)).toBe(0.82);
    expect(fieldGoalMakeProbability(52)).toBe(0.7);
    expect(fieldGoalMakeProbability(57)).toBe(0.55);
    for (let d = 18; d < 60; d += 1) expect(fieldGoalMakeProbability(d + 1)).toBeLessThanOrEqual(fieldGoalMakeProbability(d));
  });

  it('turns a miss over at the spot of the kick, minimum the 20', () => {
    expect(missedFieldGoalYardLine(60)).toBe(47);
    expect(missedFieldGoalYardLine(75)).toBe(32);
    expect(missedFieldGoalYardLine(90)).toBe(20);
    expect(missedFieldGoalYardLine(97)).toBe(20);
  });
});

describe('resolvePuntPlacement', () => {
  it('moves field position and never hands the ball over at the line of scrimmage', () => {
    let returned = 0;
    let live = 0;
    for (let seed = 1; seed <= 400; seed += 1) {
      const rng = seededRng(seed);
      for (const los of [5, 20, 35, 50, 59]) {
        const punt = resolvePuntPlacement(los, 72, rng);
        expect(punt.grossYards).toBeGreaterThanOrEqual(30);
        expect(punt.grossYards).toBeLessThanOrEqual(62);
        expect(punt.receivingYardLine).not.toBe(100 - los);
        expect(punt.receivingYardLine).toBeLessThanOrEqual(90 - los);
        expect(punt.returnYards).toBeGreaterThanOrEqual(0);
        expect(punt.returnYards).toBeLessThanOrEqual(20);
        if (punt.touchback) expect(punt.receivingYardLine).toBe(20);
        if (punt.downedInside) {
          expect(los).toBeGreaterThanOrEqual(50);
          expect(punt.receivingYardLine).toBeGreaterThanOrEqual(5);
          expect(punt.receivingYardLine).toBeLessThanOrEqual(17);
        }
        if (!punt.touchback && !punt.downedInside) {
          live += 1;
          if (punt.returned) returned += 1;
          else expect(punt.returnYards).toBe(0);
        }
      }
    }
    expect(returned / live).toBeGreaterThan(0.5);
    expect(returned / live).toBeLessThan(0.6);
  });

  it('lets punter rating move gross distance', () => {
    const meanGross = (ovr: number) => {
      const rng = seededRng(77);
      let sum = 0;
      for (let i = 0; i < 500; i += 1) sum += resolvePuntPlacement(10, ovr, rng).grossYards;
      return sum / 500;
    };
    expect(meanGross(85)).toBeGreaterThan(meanGross(55) + 3);
  });
});

// ── Game-level invariants: scripted play outcomes through the real simulator ──

const attrs = (seed: string) => mapOverallToAttributesV2(75, 5, seed);
const payload = (seed: number) => ({
  gameId: `rich-4th-${seed}`, seed, homeTeamId: 1, awayTeamId: 2, weather: 'clear' as const,
  homeOffense: attrs(`ho${seed}`), awayOffense: attrs(`ao${seed}`), homeDefense: attrs(`hd${seed}`), awayDefense: attrs(`ad${seed}`),
});

type Ctx = Parameters<typeof matchup.resolveMatchup>[2];

/** Scripted gains (no turnovers, no sacks); `gainFor` decides each snap's yards. */
function scriptPlays(gainFor: (ctx: Ctx) => number) {
  const contexts: Ctx[] = [];
  const real = matchup.resolveMatchup;
  vi.spyOn(matchup, 'resolveMatchup').mockImplementation((offense, defense, ctx, rng) => {
    const base = real(offense, defense, ctx, rng);
    contexts.push({ ...ctx });
    const yards = gainFor(ctx);
    const nextYardLine = Math.min(100, ctx.yardLine + yards);
    const firstDown = nextYardLine < 100 && yards >= ctx.distance;
    return {
      ...base, success: yards > 0, isSack: false, turnover: false, turnoverType: null, yardsGained: yards,
      nextYardLine, firstDown, nextDown: firstDown || nextYardLine >= 100 ? 1 : Math.min(4, ctx.down + 1),
      nextDistance: firstDown || nextYardLine >= 100 ? 10 : ctx.distance - yards, attributionEvents: [],
    };
  });
  return contexts;
}

const isHalftimeCrossing = (a: Ctx, b: Ctx) => a.quarter <= 2 && b.quarter >= 3;

describe('rich simulator special teams (scripted plays)', () => {
  afterEach(() => vi.restoreAllMocks());

  it('passes red-zone compression into every snap', () => {
    const contexts = scriptPlays(() => 0);
    simulateRichGame(payload(5));
    expect(contexts.length).toBeGreaterThan(0);
    expect(contexts.every((c) => c.redZoneCompression === RICH_RED_ZONE_COMPRESSION)).toBe(true);
  });

  it('punts before the snap and moves field position (never the line of scrimmage)', () => {
    let pairs = 0;
    for (const seed of [1, 2, 3, 4]) {
      const contexts = scriptPlays(() => 0);
      const game = simulateRichGame(payload(seed));
      vi.restoreAllMocks();
      // 4th-and-10 is never a "go" in Q1–Q3, so no 4th down is ever snapped there.
      expect(contexts.filter((c) => c.down === 4 && c.quarter <= 3)).toHaveLength(0);
      for (let i = 1; i < contexts.length; i += 1) {
        const prev = contexts[i - 1];
        const next = contexts[i];
        if (prev.down !== 3 || next.down !== 1 || prev.quarter > 3 || isHalftimeCrossing(prev, next)) continue;
        if (prev.yardLine >= RICH_FG_MIN_YARD_LINE) continue;
        pairs += 1;
        expect(next.yardLine).not.toBe(100 - prev.yardLine);
        expect(next.yardLine).toBeLessThanOrEqual(90 - prev.yardLine);
      }
      const punts = game.teamStats.home.punts + game.teamStats.away.punts;
      expect(punts).toBeGreaterThan(0);
      // One 'Punt' drive per punt: nothing fabricated (e.g. at halftime).
      expect(game.driveSummary.filter((d) => d.result === 'Punt')).toHaveLength(punts);
      // Three-and-outs now exist.
      expect(game.driveSummary.some((d) => d.result === 'Punt' && d.plays === 3)).toBe(true);
      expect(game.driveSummary.every((d) => d.plays > 0)).toBe(true);
    }
    expect(pairs).toBeGreaterThan(20);
  });

  it('records missed field goals as MissedFG with kicker stats and a spot-of-kick turnover', () => {
    let missed = 0;
    let checkedSpots = 0;
    for (const seed of [11, 12, 13, 14, 15, 16]) {
      const contexts = scriptPlays((c) => (c.yardLine < 62 ? 5 : 0));
      const game = simulateRichGame(payload(seed));
      vi.restoreAllMocks();
      for (const side of ['home', 'away'] as const) {
        const line = game.teamStats[side];
        const drives = game.driveSummary.filter((d) => d.team === side);
        const floorFg = (game.shutoutFloorApplied[side] ? 1 : 0)
          + (game.overtime.decidedBy === 'deadlock_fg' && (side === 'home' ? game.homeScore > game.awayScore : game.awayScore > game.homeScore) ? 1 : 0);
        expect(drives.filter((d) => d.result === 'MissedFG')).toHaveLength(line.fieldGoalsAttempted - line.fieldGoalsMade);
        expect(drives.filter((d) => d.result === 'FG')).toHaveLength(line.fieldGoalsMade - floorFg);
        missed += line.fieldGoalsAttempted - line.fieldGoalsMade;
        const kicker = Object.values(game.boxScore[side]).find((row) => row.pos === 'K');
        expect(kicker?.stats.fieldGoalsAttempted).toBe(line.fieldGoalsAttempted);
        expect(kicker?.stats.fieldGoalsMade).toBe(line.fieldGoalsMade);
      }
      // After a 3rd-down stall in range, the next snap is either a kickoff (made)
      // or the other team at the spot of the kick (missed) — never a 4th-down snap.
      for (let i = 1; i < contexts.length; i += 1) {
        const prev = contexts[i - 1];
        const next = contexts[i];
        if (prev.down !== 3 || prev.quarter > 3 || isHalftimeCrossing(prev, next)) continue;
        const kickLine = prev.yardLine + (prev.yardLine < 62 ? 5 : 0);
        if (kickLine < RICH_FG_MIN_YARD_LINE || prev.distance <= (prev.yardLine < 62 ? 5 : 0)) continue;
        expect(next.down).toBe(1);
        expect([25, missedFieldGoalYardLine(kickLine)]).toContain(next.yardLine);
        checkedSpots += 1;
      }
    }
    expect(missed).toBeGreaterThan(0);
    expect(checkedSpots).toBeGreaterThan(10);
  });

  it('turns a failed 4th-down snap over on downs at the spot (no repeated 4th down)', () => {
    let goSnaps = 0;
    for (const seed of [21, 22, 23, 24]) {
      // +3, +3, +3 leaves 4th-and-1; the 4th-down snap itself gains nothing.
      const contexts = scriptPlays((c) => (c.down === 4 ? 0 : 3));
      simulateRichGame(payload(seed));
      vi.restoreAllMocks();
      for (let i = 0; i < contexts.length - 1; i += 1) {
        const snap = contexts[i];
        if (snap.down !== 4) continue;
        goSnaps += 1;
        expect(snap.distance).toBe(1);
        const next = contexts[i + 1];
        expect(next.down).toBe(1);
        if (!isHalftimeCrossing(snap, next)) expect(next.yardLine).toBe(100 - snap.yardLine);
      }
    }
    expect(goSnaps).toBeGreaterThan(10);
  });

  it('flips possession at halftime to the team that did not receive the opening kickoff', () => {
    for (const seed of [31, 32, 33, 34, 35]) {
      const contexts = scriptPlays(() => 0);
      const game = simulateRichGame(payload(seed));
      vi.restoreAllMocks();
      expect(String(contexts[0].blockerId)).toContain('-H-');
      const firstThird = contexts.find((c) => c.quarter === 3);
      expect(firstThird).toBeDefined();
      expect(String(firstThird!.blockerId)).toContain('-A-');
      expect([firstThird!.down, firstThird!.distance, firstThird!.yardLine]).toEqual([1, 10, 25]);
      // The unfinished first-half drive is not written as a fake row.
      const recordedPlays = game.driveSummary.reduce((n, d) => n + d.plays, 0);
      expect(recordedPlays).toBeLessThanOrEqual(game.totalPlays);
      expect(game.driveSummary.every((d) => ['TD', 'FG', 'MissedFG', 'Punt', 'INT', 'Fumble', 'Downs'].includes(d.result))).toBe(true);
    }
  });
});
