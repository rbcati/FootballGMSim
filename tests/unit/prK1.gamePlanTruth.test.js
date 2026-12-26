/** @vitest-environment jsdom */
import { readFileSync } from 'node:fs';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { cleanup, fireEvent, render } from '@testing-library/react';
import GamePlanScreen from '../../src/ui/components/GamePlanScreen.jsx';
import { useWorker } from '../../src/ui/hooks/useWorker.js';
import { toWorker } from '../../src/worker/protocol.js';
import {
  deriveBlitzStrategy,
  deriveGamePlanMultipliers,
  resolvePassCallBias,
} from '../../src/core/sim/gamePlanMultipliers.ts';
import { projectSchemeExecution, schemeRunDelta } from '../../src/core/sim/schemeExecution.ts';
import { resolveMatchup } from '../../src/core/sim/matchupEngine.ts';
import { mapOverallToAttributesV2 } from '../../src/core/migration/attributeMigrator.ts';

const attrs = (patch = {}) => ({
  ...Object.fromEntries(Object.keys(mapOverallToAttributesV2(75)).map((key) => [key, 75])),
  ...patch,
});
const player = (id, pos, patch = {}) => ({ id, pos, teamId: 1, ovr: 75, attributesV2: attrs(), ...patch });
const ctx = { down: 1, distance: 10, yardLine: 25, quarter: 1, clockSec: 900 };
const probability = (playType, extra = {}) =>
  resolveMatchup(attrs(), attrs(), { ...ctx, playType, ...extra }, () => 0.9).successProbability;
const plan = (runPassBalance, insights = {}) =>
  deriveGamePlanMultipliers({ gamePlan: { runPassBalance }, weeklyPrepState: { insights } });

describe('PR K1 Run / Pass slider', () => {
  it('shifts calls by up to 6 points without a scouting note', () => {
    expect([0, 25, 50, 75, 100].map((value) => resolvePassCallBias(plan(value))))
      .toEqual([-0.06, -0.03, 0, 0.03, 0.06]);
    expect(resolvePassCallBias(plan(500))).toBe(0.06);
    expect(resolvePassCallBias(plan(-500))).toBe(-0.06);
  });

  it('caps the slider and a matching scouting note at 6 points combined', () => {
    const note = { weakSecondary: true, weakRunDefense: true };
    expect(resolvePassCallBias(plan(60, note))).toBeCloseTo(0.054, 10);
    expect(resolvePassCallBias(plan(100, note))).toBe(0.06);
    expect(resolvePassCallBias(plan(0, note))).toBe(-0.06);
  });

  it('reaches -3% pass and +5% run success at full lean, and nothing at 50', () => {
    const lean = (value) => {
      const { passLeanCounterDelta, runLeanCounterDelta } = plan(value);
      return [passLeanCounterDelta, runLeanCounterDelta];
    };
    expect(lean(0)).toEqual([0, 0.05]);
    expect(lean(25)).toEqual([0, 0.025]);
    expect(lean(50)).toEqual([0, 0]);
    expect(lean(75)).toEqual([-0.015, 0]);
    expect(lean(100)).toEqual([-0.03, 0]);
  });

  it('applies each counterweight only to its own play type', () => {
    const full = { passLeanCounterDelta: -0.03, runLeanCounterDelta: 0.05 };
    expect(probability('pass', full) / probability('pass')).toBeCloseTo(0.97, 12);
    expect(probability('run', full) / probability('run')).toBeCloseTo(1.05, 12);
  });

  it.each([undefined, null, {}, { runPassBalance: null }, { runPassBalance: '' }, { runPassBalance: 'bad' }, { runPassBalance: 50 }])(
    'keeps missing or neutral plan %j at exact zero',
    (gamePlan) => {
      const derived = deriveGamePlanMultipliers({ gamePlan });
      expect(derived).toMatchObject({ passCallShift: 0, passLeanCounterDelta: 0, runLeanCounterDelta: 0 });
      expect(resolvePassCallBias(derived)).toBe(0);
    },
  );
});

describe('PR K1 scheme execution', () => {
  const deepQb = (id = 1) => player(id, 'QB', {
    attributesV2: attrs({ throwPower: 99, throwAccuracyDeep: 99, throwAccuracyShort: 30, release: 30, decisionMaking: 30 }),
  });
  const line = (count) => Array.from({ length: count }, (_, index) => player(index + 10, 'OL'));
  const ol = (strength, footwork) => player(1, 'OL', {
    attributesV2: attrs({ passBlockStrength: strength, passBlockFootwork: footwork }),
  });
  const offense = (units, offSchemeId) => projectSchemeExecution(units, [], { offSchemeId });

  it('multiplies diluted unit evidence by 12 under the unchanged 2.5% cap', () => {
    // One maxed seat out of 24 is 1/24 evidence; 12x makes that half the cap.
    expect(offense([deepQb(), ...line(23)], 'VERTICAL').offense).toBeCloseTo(0.0125, 12);
    expect(offense([deepQb()], 'VERTICAL').offense).toBe(0.025);
    expect(offense([deepQb()], 'WEST_COAST').offense).toBe(-0.025);
  });

  it('keeps the 15-point dead zone on synthesized attributes', () => {
    expect(offense([ol(80, 65)], 'SMASHMOUTH').run).toBe(0);
    expect(offense([ol(81, 65), ...line(23)], 'SMASHMOUTH').run).toBeGreaterThan(0);
  });

  it('gives Smashmouth a run-only delta capped at 3.5%', () => {
    const power = offense([ol(99, 30)], 'SMASHMOUTH');
    expect(power).toMatchObject({ offense: 0, run: 0.035 });
    expect(offense([ol(30, 99)], 'SMASHMOUTH').run).toBe(-0.035);
    expect(schemeRunDelta({ ...power, run: 9 })).toBe(0.035);
    expect(probability('run', { schemeRunDelta: power.run }) / probability('run')).toBeCloseTo(1.035, 12);
    expect(probability('pass', { schemeRunDelta: power.run })).toBe(probability('pass'));
  });

  it('compares complete legacy ratings with the West Coast / Vertical average', () => {
    const ratings = { catching: 70, awareness: 70, speed: 70, juking: 70, acceleration: 70, trucking: 90 };
    const back = player(1, 'RB', { ratings });
    // Smashmouth fit 77 vs. 70/70: 7/20 evidence, over 12 seats, times 12.
    expect(offense([back, ...line(11)], 'SMASHMOUTH').run).toBeCloseTo((7 / 20) * 0.035, 12);
    expect(offense([player(1, 'RB', { ratings: { ...ratings, trucking: 70 } })], 'SMASHMOUTH').run).toBe(0);
  });

  it.each([undefined, null, ''])('returns exact zero for missing scheme %j instead of West Coast', (scheme) => {
    expect(offense([deepQb()], 'WEST_COAST').offense).not.toBe(0);
    const result = projectSchemeExecution([deepQb()], [], { offSchemeId: scheme, defSchemeId: scheme });
    expect(result).toMatchObject({ offense: 0, defense: 0 });
    expect(schemeRunDelta(result)).toBe(0);
    expect(schemeRunDelta(undefined)).toBe(0);
  });
});

describe('PR K1 blitz explosive risk', () => {
  it('uses the 0.02 coefficient above neutral and leaves the other terms alone', () => {
    expect(deriveBlitzStrategy(100)).toEqual({
      blitzFrequency: 100, blitzPressureDelta: 0.12, blitzCoverageExposureDelta: 0.09, blitzExplosiveRiskDelta: 0.02,
    });
    expect(deriveBlitzStrategy(65).blitzExplosiveRiskDelta).toBe(0.01);
    expect(deriveBlitzStrategy(0)).toMatchObject({
      blitzPressureDelta: -0.05, blitzCoverageExposureDelta: -0.025, blitzExplosiveRiskDelta: -0.01,
    });
  });

  it('is exact zero at neutral 30', () => {
    expect(deriveBlitzStrategy(30)).toEqual({
      blitzFrequency: 30, blitzPressureDelta: 0, blitzCoverageExposureDelta: 0, blitzExplosiveRiskDelta: 0,
    });
  });
});

describe('PR K1 Game Plan screen', () => {
  const league = (gamePlan) => ({
    activeLeagueId: 'k1', year: 2026, week: 3, seasonId: 's1', phase: 'regular', userTeamId: 1,
    teams: [
      { id: 1, name: 'Bears', abbr: 'CHI', roster: [], strategies: { offSchemeId: 'SMASHMOUTH', defSchemeId: 'COVER_2', gamePlan } },
      { id: 2, name: 'Lions', abbr: 'DET', roster: [] },
    ],
    schedule: { weeks: [{ week: 3, games: [{ id: 'g3', home: 1, away: 2, played: false }] }] },
  });
  const screenWith = (gamePlan, actions) => React.createElement(GamePlanScreen, { league: league(gamePlan), actions });
  const clickSave = (container) => {
    fireEvent.click(container.querySelector('.app-game-plan-save-btn'));
    return container.querySelector('.app-inline-toast')?.textContent ?? null;
  };

  beforeEach(() => localStorage.clear());
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

  it('drops the Special Teams toggles and states what each gated slider really does', () => {
    const plan80 = { runPassBalance: 50, aggressionLevel: 80, deepShortBalance: 30, blitzFrequency: 30 };
    const html = renderToStaticMarkup(React.createElement(GamePlanScreen, { league: league(plan80) }));
    expect(html).not.toMatch(/Special Teams|Kick Return|Punt Return|Kickoff Coverage/);
    expect(html).not.toMatch(/>Aggressive<|Deep Shots/);
    expect(html).toMatch(/Only 45% or lower[^<]*explosive opponent offense[^<]*Higher settings are neutral/);
    expect(html).toMatch(/Only 42% or lower[^<]*elite opponent pass rush[^<]*Higher settings are neutral/);
    expect(html).toContain('80% · Neutral');
    expect(html).toContain('30% · Quick');
  });

  it('loads and saves a legacy plan with its unused special-teams keys intact', () => {
    const legacy = {
      runPassBalance: 57, aggressionLevel: 48, deepShortBalance: 39, blitzFrequency: 42,
      kickReturn: 'risky', puntReturn: 'fair_catch', coverage: 'pin_deep',
    };
    const actions = { updateStrategy: vi.fn() };
    clickSave(render(screenWith(legacy, actions)).container);
    expect(actions.updateStrategy).toHaveBeenCalledTimes(1);
    expect(actions.updateStrategy.mock.calls[0][0].gamePlan).toEqual(legacy);
  });

  it('sends the exact payload, with no special-teams keys, through the real useWorker actions', () => {
    const postMessage = vi.fn();
    vi.stubGlobal('Worker', class { postMessage = postMessage; terminate() {} });
    let actions;
    render(React.createElement(function Harness() { ({ actions } = useWorker()); return null; }));
    expect(actions.updateStrategy).toBeTypeOf('function');
    expect(actions).not.toHaveProperty('send');

    const gamePlan = { runPassBalance: 0, aggressionLevel: 50, deepShortBalance: 50, blitzFrequency: 100 };
    expect(clickSave(render(screenWith(gamePlan, actions)).container)).toBe('Plan saved for Week 3.');
    const sent = postMessage.mock.calls.map(([message]) => message).filter(({ type }) => type === toWorker.UPDATE_STRATEGY);
    expect(sent.map(({ payload }) => payload)).toEqual([{
      offSchemeId: 'SMASHMOUTH', defSchemeId: 'COVER_2',
      offPlanId: 'BALANCED', defPlanId: 'BALANCED', riskId: 'BALANCED',
      gamePlan,
    }]);
  });

  it('does not claim a save when updateStrategy is missing or not a function', () => {
    const { container, rerender } = render(screenWith(undefined, {}));
    expect(clickSave(container)).toBeNull();
    rerender(screenWith(undefined, { updateStrategy: 'nope' }));
    expect(clickSave(container)).toBeNull();
  });

  it('keeps the screen on the updateStrategy action that useWorker exposes', () => {
    const source = (path) => readFileSync(`src/ui/${path}`, 'utf8');
    expect(source('hooks/useWorker.js')).toMatch(/updateStrategy: \(payload\) =>\s*send\(toWorker\.UPDATE_STRATEGY, payload\)/);
    const screen = source('components/GamePlanScreen.jsx');
    expect(screen).toMatch(/actions\.updateStrategy\(\{/);
    expect(screen).not.toMatch(/actions(\?\.|\.)send\b/);
  });
});
