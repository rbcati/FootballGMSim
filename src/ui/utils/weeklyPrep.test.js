import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  deriveWeeklyPrepState,
  getWeeklyPrepProgress,
  markWeeklyPrepStep,
  clearWeeklyPrepForWeek,
  normalizeGamePlan,
  getStoredGamePlan,
  saveStoredGamePlan,
  resetStoredGamePlan,
  getWeeklyPrepDraftPlan,
  saveWeeklyPrepDraftPlan,
  GAME_PLAN_DEFAULTS,
  GAME_PLAN_PRESETS,
  recommendGamePlanPreset,
} from './weeklyPrep.js';
import { resolveGamePlanForLeague } from './gamePlanHydration.js';

const league = {
  activeLeagueId: 'league-main',
  year: 2028,
  week: 6,
  seasonId: 's-2028',
  phase: 'regular',
  userTeamId: 1,
  teams: [
    {
      id: 1,
      name: 'Bears',
      abbr: 'CHI',
      wins: 4,
      losses: 1,
      ovr: 85,
      offenseRating: 84,
      defenseRating: 82,
      recentResults: ['W', 'W', 'L', 'W', 'W'],
      roster: [
        { id: 11, pos: 'QB', ovr: 86, teamId: 1, depthChart: { rowKey: 'QB' } },
        { id: 12, pos: 'RB', ovr: 80, teamId: 1, injuredWeeks: 3, depthChart: { rowKey: 'RB' } },
        { id: 13, pos: 'RB', ovr: 67, teamId: 1 },
        { id: 14, pos: 'WR', ovr: 78, teamId: 1 },
      ],
      strategies: { offSchemeId: 'WEST_COAST' },
    },
    {
      id: 2,
      name: 'Lions',
      abbr: 'DET',
      wins: 2,
      losses: 3,
      ovr: 80,
      offenseRating: 87,
      defenseRating: 74,
      recentResults: ['L', 'L', 'W', 'L', 'W'],
      ptsFor: 110,
      ptsAgainst: 145,
      roster: [],
    },
  ],
  schedule: {
    weeks: [
      { week: 6, games: [{ id: 'g6', home: { id: 1 }, away: { id: 2 }, played: false }] },
    ],
  },
};

describe('weeklyPrep', () => {
  it('resets weekly prep progress when week advances', () => {
    const bucket = new Map();
    global.window = {
      localStorage: {
        getItem: (key) => bucket.get(key) ?? null,
        setItem: (key, value) => bucket.set(key, String(value)),
        removeItem: (key) => bucket.delete(key),
      },
    };
    const scopedLeague = { activeLeagueId: 'league-reset', seasonId: 's-reset', week: 3, userTeamId: 1 };
    markWeeklyPrepStep(scopedLeague, 'planReviewed', true);
    expect(getWeeklyPrepProgress(scopedLeague).planReviewed).toBe(true);
    clearWeeklyPrepForWeek(scopedLeague);
    expect(getWeeklyPrepProgress(scopedLeague).planReviewed).toBe(false);
    delete global.window;
  });

  it('isolates prep and game plans for identical team/week coordinates across saves', () => {
    const bucket = new Map();
    global.window = { localStorage: { getItem: (key) => bucket.get(key) ?? null, setItem: (key, value) => bucket.set(key, String(value)), removeItem: (key) => bucket.delete(key) } };
    const saveA = { ...league, activeLeagueId: 'league_A', year: 2026, seasonId: '2026', week: 1 };
    const saveB = { ...saveA, activeLeagueId: 'league_B' };

    markWeeklyPrepStep(saveA, 'opponentScouted', true);
    saveStoredGamePlan(saveA, { runPassBalance: 65, aggressionLevel: 60, deepShortBalance: 55 });
    expect(getWeeklyPrepProgress(saveB).opponentScouted).toBe(false);
    expect(getStoredGamePlan(saveB)).toEqual({});

    markWeeklyPrepStep(saveB, 'lineupChecked', true);
    saveStoredGamePlan(saveB, { runPassBalance: 35, aggressionLevel: 40, deepShortBalance: 45 });
    expect(getStoredGamePlan(saveA).runPassBalance).toBe(65);
    expect(getWeeklyPrepProgress(saveA).opponentScouted).toBe(true);
    expect(getWeeklyPrepProgress(saveA).lineupChecked).toBe(false);
    delete global.window;
  });

  it('builds opponent scout/readiness model from league context', () => {
    const prep = deriveWeeklyPrepState(league);
    expect(prep.opponentSnapshot.record).toBe('2-3');
    expect(prep.opponentStrengths.length).toBeGreaterThan(0);
    expect(prep.opponentWeaknesses.length).toBeGreaterThan(0);
    expect(prep.lineupIssues.length).toBeGreaterThan(0);
    expect(prep.recommendations.length).toBeGreaterThan(0);
    expect(prep.readinessLabel).toContain('remaining');
    expect(prep.prepMultipliers).toBeTruthy();
    expect(Array.isArray(prep.prepSummary.reasons)).toBe(true);
  });

  it('is safe with partial saves and missing opponent data', () => {
    const prep = deriveWeeklyPrepState({
      year: 2028,
      week: 1,
      userTeamId: 1,
      teams: [{ id: 1, name: 'Legacy', roster: [] }],
      schedule: { weeks: [] },
    });

    expect(prep.nextGame).toBeNull();
    expect(prep.recommendations).toEqual([]);
    expect(Array.isArray(prep.lineupIssues)).toBe(true);
    expect(prep.readinessLabel).toContain('remaining');
    expect(prep.prepSummary).toBeTruthy();
  });
});

describe('game plan write helpers', () => {
  let bucket;

  beforeEach(() => {
    bucket = new Map();
    global.window = {
      localStorage: {
        getItem: (key) => bucket.get(key) ?? null,
        setItem: (key, value) => bucket.set(key, String(value)),
        removeItem: (key) => bucket.delete(key),
      },
    };
  });

  afterEach(() => {
    delete global.window;
  });

  it('normalizeGamePlan returns defaults for empty input', () => {
    expect(normalizeGamePlan({})).toEqual({ runPassBalance: 50, aggressionLevel: 50, deepShortBalance: 50 });
  });

  it('normalizeGamePlan clamps out-of-range values', () => {
    expect(normalizeGamePlan({ runPassBalance: 150, aggressionLevel: -10, deepShortBalance: 75 })).toEqual({
      runPassBalance: 100,
      aggressionLevel: 0,
      deepShortBalance: 75,
    });
  });

  it('normalizeGamePlan replaces non-numeric fields with defaults', () => {
    expect(normalizeGamePlan({ runPassBalance: 'bad', aggressionLevel: undefined, deepShortBalance: NaN })).toEqual({
      runPassBalance: GAME_PLAN_DEFAULTS.runPassBalance,
      aggressionLevel: GAME_PLAN_DEFAULTS.aggressionLevel,
      deepShortBalance: GAME_PLAN_DEFAULTS.deepShortBalance,
    });
  });

  it('normalizeGamePlan is safe with null and undefined input', () => {
    expect(normalizeGamePlan(null)).toEqual({ runPassBalance: 50, aggressionLevel: 50, deepShortBalance: 50 });
    expect(normalizeGamePlan(undefined)).toEqual({ runPassBalance: 50, aggressionLevel: 50, deepShortBalance: 50 });
  });

  it('saveStoredGamePlan and getStoredGamePlan round-trip correctly', () => {
    saveStoredGamePlan(league, { runPassBalance: 65, aggressionLevel: 60, deepShortBalance: 55 });
    const plan = getStoredGamePlan(league);
    expect(plan.runPassBalance).toBe(65);
    expect(plan.aggressionLevel).toBe(60);
    expect(plan.deepShortBalance).toBe(55);
  });

  it.each([
    ['A then B', ['league_A', 'league_B']],
    ['B then A', ['league_B', 'league_A']],
  ])('never assigns an ambiguous legacy game plan based on load order: %s', (_, loadOrder) => {
    const saveA = { ...league, activeLeagueId: 'league_A', year: 2026, seasonId: '2026', week: 1, userTeamId: 1 };
    const saveB = { ...saveA, activeLeagueId: 'league_B' };
    const saves = { league_A: saveA, league_B: saveB };
    const legacyPlan = {
      runPassBalance: 72,
      kickReturn: 'aggressive',
    };
    bucket.set('footballgm_gameplan_v1', JSON.stringify(legacyPlan));

    for (const leagueId of loadOrder) {
      expect(getStoredGamePlan(saves[leagueId])).toEqual({});
    }

    expect(bucket.get('footballgm_gameplan_v1')).toBe(JSON.stringify(legacyPlan));
    expect(bucket.has('footballgm_gameplan_v1:league_A')).toBe(false);
    expect(getStoredGamePlan(saveB)).toEqual({});
    expect(bucket.has('footballgm_gameplan_v1:league_B')).toBe(false);
    expect(resolveGamePlanForLeague({
      scopedPlan: getStoredGamePlan(saveA),
      persistedPlan: { runPassBalance: 41, kickReturn: 'safe' },
    })).toMatchObject({ runPassBalance: 41, kickReturn: 'safe' });
  });

  it('keeps scoped plans isolated and never lets them override the saved plan', () => {
    const saveA = { ...league, activeLeagueId: 'league_A' };
    const saveB = { ...league, activeLeagueId: 'league_B' };
    saveStoredGamePlan(saveA, { runPassBalance: 65, kickReturn: 'aggressive' });

    expect(resolveGamePlanForLeague({
      scopedPlan: getStoredGamePlan(saveA),
      persistedPlan: { runPassBalance: 41, kickReturn: 'safe' },
    })).toMatchObject({ runPassBalance: 41, kickReturn: 'safe' });
    expect(getStoredGamePlan(saveB)).toEqual({});
  });

  it('keeps an unsaved Weekly Prep draft out of the saved plan', () => {
    const withSavedPlan = {
      ...league,
      teams: league.teams.map((team) => (team.id === league.userTeamId
        ? { ...team, strategies: { ...team.strategies, gamePlan: { runPassBalance: 69 } } }
        : team)),
    };
    saveStoredGamePlan(withSavedPlan, { runPassBalance: 69 });
    saveWeeklyPrepDraftPlan(withSavedPlan, { runPassBalance: 20 });

    expect(getStoredGamePlan(withSavedPlan).runPassBalance).toBe(69);
    expect(getWeeklyPrepDraftPlan(withSavedPlan).runPassBalance).toBe(20);
    const prep = deriveWeeklyPrepState(withSavedPlan);
    expect(prep.gamePlan.runPassBalance).toBe(69);
    expect(prep.draftPlan.runPassBalance).toBe(20);
  });

  it('shows the worker plan when the local copy is out of date', () => {
    saveStoredGamePlan(league, { runPassBalance: 50 });
    const prep = deriveWeeklyPrepState({
      ...league,
      teams: league.teams.map((team) => (team.id === league.userTeamId
        ? { ...team, strategies: { gamePlan: { runPassBalance: 69 } } }
        : team)),
    });
    expect(prep.gamePlan.runPassBalance).toBe(69);
    expect(prep.draftPlan).toBeNull();
  });

  it('drops the draft once a plan is saved on the Game Plan screen', () => {
    saveWeeklyPrepDraftPlan(league, { runPassBalance: 20 });
    saveStoredGamePlan(league, { runPassBalance: 69 });
    expect(getWeeklyPrepDraftPlan(league)).toBeNull();
  });

  it('resetStoredGamePlan restores defaults', () => {
    saveStoredGamePlan(league, { runPassBalance: 80, aggressionLevel: 70, deepShortBalance: 65 });
    resetStoredGamePlan(league);
    const plan = getStoredGamePlan(league);
    expect(plan.runPassBalance).toBe(50);
    expect(plan.aggressionLevel).toBe(50);
    expect(plan.deepShortBalance).toBe(50);
  });

  it('does not crash when window/localStorage is unavailable', () => {
    delete global.window;
    expect(() => saveStoredGamePlan(league, { runPassBalance: 60 })).not.toThrow();
    expect(() => resetStoredGamePlan(league)).not.toThrow();
    expect(() => getStoredGamePlan(league)).not.toThrow();
    expect(getStoredGamePlan(league)).toEqual({});
  });

  it('each preset sets only the three supported fields (plus label)', () => {
    for (const [key, preset] of Object.entries(GAME_PLAN_PRESETS)) {
      const fields = Object.keys(preset).filter((k) => k !== 'label').sort();
      expect(fields).toEqual(['aggressionLevel', 'deepShortBalance', 'runPassBalance'], `preset ${key} has unexpected fields`);
    }
  });

  it('recommendGamePlanPreset maps weakSecondary to attackWeakSecondary', () => {
    expect(recommendGamePlanPreset({ prep: { insights: { weakSecondary: true } } })).toBe('attackWeakSecondary');
  });

  it('recommendGamePlanPreset maps weakRunDefense to groundControl', () => {
    expect(recommendGamePlanPreset({ prep: { insights: { weakRunDefense: true } } })).toBe('groundControl');
  });

  it('recommendGamePlanPreset maps elitePassRush to quickGame', () => {
    expect(recommendGamePlanPreset({ prep: { insights: { elitePassRush: true } } })).toBe('quickGame');
  });

  it('recommendGamePlanPreset maps explosiveOpponentOffense to conservativeUnderdog', () => {
    expect(recommendGamePlanPreset({ prep: { insights: { explosiveOpponentOffense: true } } })).toBe('conservativeUnderdog');
  });

  it('recommendGamePlanPreset defaults to balanced for balanced matchup or no insight', () => {
    expect(recommendGamePlanPreset({ prep: { insights: { balancedMatchup: true } } })).toBe('balanced');
    expect(recommendGamePlanPreset({ prep: { insights: {} } })).toBe('balanced');
    expect(recommendGamePlanPreset({})).toBe('balanced');
  });
});
