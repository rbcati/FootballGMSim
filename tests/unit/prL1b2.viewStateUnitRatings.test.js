import 'fake-indexeddb/auto';
import { beforeAll, describe, expect, it } from 'vitest';
import { cache } from '../../src/db/cache.js';
import { dispatchWorker, loadWorkerModule } from '../../src/testSupport/dynastySoakRunner.js';
import { toUI, toWorker } from '../../src/worker/protocol.js';

const RATING_KEYS = ['offenseRating', 'defenseRating', 'offRating', 'defRating', 'offOvr', 'defOvr'];
const storedRatings = (id) => {
  const team = cache.getTeam(id);
  return Object.fromEntries(RATING_KEYS.filter((key) => key in team).map((key) => [key, team[key]]));
};
/** REQUEST_FULL_STATE posts buildViewState() unmodified. */
const viewTeams = async () => {
  const reply = await dispatchWorker(toWorker.REQUEST_FULL_STATE, {}, { timeoutMs: 30_000 });
  expect(reply.type).toBe(toUI.FULL_STATE);
  return reply.payload.teams;
};
/** Mean of the best N at each spot, computed without the worker's own helper. */
const meanOfBest = (roster, spots) => {
  const starters = spots.flatMap(([positions, count]) => roster
    .filter((player) => positions.includes(player.pos))
    .map((player) => player.ovr)
    .sort((a, b) => b - a)
    .slice(0, count));
  return Math.round(starters.reduce((sum, ovr) => sum + ovr, 0) / starters.length);
};
const OFFENSE = [[['QB'], 1], [['RB', 'HB', 'FB'], 1], [['WR', 'FL', 'SE'], 3], [['TE'], 1], [['OL', 'OT', 'LT', 'RT', 'OG', 'LG', 'RG', 'C', 'T', 'G'], 5]];
const DEFENSE = [[['DL', 'DE', 'DT', 'EDGE', 'NT', 'IDL'], 4], [['LB', 'MLB', 'OLB', 'ILB'], 3], [['DB', 'CB', 'S', 'SS', 'FS', 'NCB'], 4]];

describe.sequential('PR L1b-2 display-only unit ratings in buildViewState', () => {
  beforeAll(async () => {
    await loadWorkerModule();
    await dispatchWorker(toWorker.INIT, {}, { timeoutMs: 30_000 });
    await dispatchWorker(toWorker.USE_SAFE_STARTER_LEAGUE, {
      slotKey: 'save_slot_1', options: { rngSeed: 1846, userTeamId: 0, name: 'View ratings' },
    }, { timeoutMs: 60_000 });
  }, 120_000);

  it('sends real numbers for every team on a fresh league without rating the stored teams', async () => {
    const stored = cache.getAllTeams();
    expect(stored).toHaveLength(32);
    const before = structuredClone(stored);
    expect(before.every((team) => RATING_KEYS.every((key) => !(key in team)))).toBe(true);

    const teams = await viewTeams();

    expect(teams).toHaveLength(32);
    for (const team of teams) {
      const roster = cache.getPlayersByTeam(team.id);
      expect(team.offOvr).toBe(meanOfBest(roster, OFFENSE));
      expect(team.defOvr).toBe(meanOfBest(roster, DEFENSE));
      expect(team.offOvr).toBeGreaterThan(0);
      expect(team.defOvr).toBeGreaterThan(0);
      // Screens read these first, so a team that stores none shows its real units, not 0.
      expect(team).toMatchObject({
        offenseRating: team.offOvr, defenseRating: team.defOvr, offRating: team.offOvr, defRating: team.defOvr,
      });
    }
    // Absent before, absent after: sim prep still falls back to team.ovr.
    expect(cache.getAllTeams()).toEqual(before);
    expect(cache.getAllTeams().some((team) => 'offenseRating' in team || 'defenseRating' in team)).toBe(false);
  });

  it('leaves the ratings stored on an existing save unchanged while showing current ones', async () => {
    const stale = { offenseRating: 41, defenseRating: 42, offRating: 41, defRating: 42, offOvr: 41, defOvr: 42 };
    cache.updateTeam(0, stale);

    const team = (await viewTeams()).find(({ id }) => id === 0);

    const roster = cache.getPlayersByTeam(0);
    expect(team.offOvr).toBe(meanOfBest(roster, OFFENSE));
    expect(team.defOvr).toBe(meanOfBest(roster, DEFENSE));
    expect(team.offOvr).not.toBe(41);
    expect(team.defOvr).not.toBe(42);
    expect(team).toMatchObject({ offenseRating: 41, defenseRating: 42 });
    expect(storedRatings(0)).toEqual(stale);
  });

  it('keeps stored legacy plan keys when only schemes and sliders are saved', async () => {
    const legacy = { offPlanId: 'AGGRESSIVE_PASSING', defPlanId: 'BLITZ_HEAVY', riskId: 'AGGRESSIVE', starTargetId: 'qb1' };
    cache.updateTeam(0, { strategies: { ...cache.getTeam(0).strategies, ...legacy } });
    const save = (payload) => globalThis.self.onmessage({ data: { type: toWorker.UPDATE_STRATEGY, payload } });

    save({ offSchemeId: 'SMASHMOUTH', defSchemeId: 'COVER_2' });
    save({ offSchemeId: 'SMASHMOUTH', defSchemeId: 'COVER_2', gamePlan: { runPassBalance: 35 } });
    // The worker queue is sequential, so this reply means both saves are done.
    const team = (await viewTeams()).find(({ id }) => id === 0);

    expect(team.strategies).toEqual({ offSchemeId: 'SMASHMOUTH', defSchemeId: 'COVER_2', gamePlan: { runPassBalance: 35 } });
    // A copy, so the last state sent keeps its own values for the next delta.
    expect(team.strategies.gamePlan).not.toBe(cache.getTeam(0).strategies.gamePlan);
    expect(cache.getTeam(0).strategies).toMatchObject({
      ...legacy, offSchemeId: 'SMASHMOUTH', defSchemeId: 'COVER_2', gamePlan: { runPassBalance: 35 },
    });
  });
});
