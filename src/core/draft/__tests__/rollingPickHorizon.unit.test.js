/**
 * planRollingPickHorizon: the rolling three-season draft-pick horizon.
 *
 * Pick id is the authoritative identity; (season, round, originalOwner) over
 * regular records is the secondary existence key. Wholly missing
 * (season, round) groups are generated for every team; complete groups are
 * left alone; anything ambiguous fails closed (reported, nothing created).
 */
import { describe, expect, it } from 'vitest';
import {
  planRollingPickHorizon,
  isCompensatoryPick,
  resolveDraftSlotsFromInventory,
} from '../draftPickInventory.js';
import { validatePickOwnership } from '../../trades/draftPickIntegrity.js';

const TEAM_COUNT = 32;
const ROUNDS = 7;

function regularPick(teamId, season, round, overrides = {}) {
  return {
    id: `p-${teamId}-${season}-${round}`,
    season,
    round,
    originalOwner: teamId,
    currentOwner: teamId,
    isCompensatory: false,
    ...overrides,
  };
}

/** A league whose teams hold a full regular set for each of `seasons`. */
function league(seasons = [], { teamCount = TEAM_COUNT, rounds = ROUNDS } = {}) {
  return Array.from({ length: teamCount }, (_, id) => ({
    id,
    picks: seasons.flatMap((season) => Array.from({ length: rounds }, (_, r) => regularPick(id, season, r + 1))),
  }));
}

/** Attach planned records to their original owner, as the worker does. */
function attach(teams, created) {
  const out = teams.map((t) => ({ ...t, picks: [...t.picks] }));
  for (const pick of created) out.find((t) => String(t.id) === String(pick.originalOwner)).picks.push(pick);
  return out;
}

const allPicks = (teams) => teams.flatMap((t) => t.picks);
const regularCount = (teams, season) => allPicks(teams).filter((p) => p.season === season && !isCompensatoryPick(p)).length;

describe('planRollingPickHorizon: generation', () => {
  it('creates 32 teams x 7 rounds for every wholly missing horizon season', () => {
    const teams = league([2026]);
    const { created, ambiguities, seasons } = planRollingPickHorizon({ teams, year: 2026, rounds: ROUNDS });
    expect(seasons).toEqual([2026, 2027, 2028]);
    expect(ambiguities).toEqual([]);
    expect(created).toHaveLength(2 * TEAM_COUNT * ROUNDS);
    for (const season of [2027, 2028]) {
      for (let teamId = 0; teamId < TEAM_COUNT; teamId++) {
        const own = created.filter((p) => p.season === season && p.originalOwner === teamId);
        expect(own.map((p) => p.round).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7]);
        for (const p of own) {
          expect(p).toMatchObject({ currentOwner: teamId, isCompensatory: false });
          expect(p.id).toBe(`pick-${season}-r${p.round}-t${teamId}`);
        }
      }
    }
  });

  it('creates nothing for an empty league or invalid inputs', () => {
    expect(planRollingPickHorizon({ teams: [], year: 2026, rounds: 7 }).created).toEqual([]);
    expect(planRollingPickHorizon({ teams: league([]), year: null, rounds: 7 }).created).toEqual([]);
    expect(planRollingPickHorizon({ teams: league([]), year: 2026, rounds: 0 }).created).toEqual([]);
  });

  it('honours a configurable draftRounds setting (rounds beyond the setting are ignored)', () => {
    const five = planRollingPickHorizon({ teams: league([]), year: 2026, rounds: 5 });
    expect(five.created).toHaveLength(3 * TEAM_COUNT * 5);
    expect(Math.max(...five.created.map((p) => p.round))).toBe(5);

    // A league that raised draftRounds to 9: the generated 7 rounds stay, rounds 8-9 are added.
    const nine = planRollingPickHorizon({ teams: league([2026, 2027, 2028]), year: 2026, rounds: 9 });
    expect(nine.ambiguities).toEqual([]);
    expect(nine.created).toHaveLength(3 * TEAM_COUNT * 2);
    expect(new Set(nine.created.map((p) => p.round))).toEqual(new Set([8, 9]));
  });

  it('does not mutate its input', () => {
    const teams = league([2026]);
    const before = JSON.stringify(teams);
    planRollingPickHorizon({ teams, year: 2026, rounds: ROUNDS });
    expect(JSON.stringify(teams)).toBe(before);
  });

  it('skips the current season while a draft is running (its board is fixed)', () => {
    const { created, seasons } = planRollingPickHorizon({ teams: league([]), year: 2026, rounds: ROUNDS, draftActive: true });
    expect(seasons).toEqual([2027, 2028]);
    expect(created.some((p) => p.season === 2026)).toBe(false);
    expect(created).toHaveLength(2 * TEAM_COUNT * ROUNDS);
  });
});

describe('planRollingPickHorizon: idempotency and preservation', () => {
  it('is idempotent: a second run on the result creates nothing', () => {
    const teams = league([2026]);
    const first = planRollingPickHorizon({ teams, year: 2026, rounds: ROUNDS });
    const after = attach(teams, first.created);
    const second = planRollingPickHorizon({ teams: after, year: 2026, rounds: ROUNDS });
    expect(second.created).toEqual([]);
    expect(second.ambiguities).toEqual([]);
    for (const season of [2026, 2027, 2028]) expect(regularCount(after, season)).toBe(TEAM_COUNT * ROUNDS);
    expect(validatePickOwnership({ teams: after }).valid).toBe(true);
  });

  it('keeps traded picks with their holder, currentOwner and originalOwner', () => {
    const teams = league([2026, 2027]);
    // Team 5's 2027 1st now belongs to team 9.
    const traded = teams[5].picks.find((p) => p.season === 2027 && p.round === 1);
    teams[5].picks = teams[5].picks.filter((p) => p !== traded);
    teams[9].picks.push({ ...traded, currentOwner: 9 });

    const { created, ambiguities } = planRollingPickHorizon({ teams, year: 2026, rounds: ROUNDS });
    expect(ambiguities).toEqual([]);
    expect(created.every((p) => p.season === 2028)).toBe(true);
    const after = attach(teams, created);
    const record = allPicks(after).filter((p) => p.id === traded.id);
    expect(record).toHaveLength(1);
    expect(record[0]).toMatchObject({ originalOwner: 5, currentOwner: 9 });
    expect(after[9].picks.some((p) => p.id === traded.id)).toBe(true);
    expect(validatePickOwnership({ teams: after }).valid).toBe(true);
  });

  it('never regenerates spent / past seasons', () => {
    // League year 2029: 2026-2028 are spent drafts still in the inventory.
    const teams = league([2026, 2027, 2028]);
    const { created, seasons } = planRollingPickHorizon({ teams, year: 2029, rounds: ROUNDS });
    expect(seasons).toEqual([2029, 2030, 2031]);
    expect(created.some((p) => p.season < 2029)).toBe(false);
    for (const season of [2026, 2027, 2028]) expect(regularCount(attach(teams, created), season)).toBe(TEAM_COUNT * ROUNDS);
  });

  it('excludes compensatory picks from existence checks (they neither satisfy nor block a round)', () => {
    const teams = league([2026]);
    // Compensatory awards in 2027 round 3 (canonical and legacy flag) where no regular record exists.
    teams[4].picks.push({ id: 'comp-a', season: 2027, round: 3, originalOwner: 4, currentOwner: 4, isCompensatory: true });
    teams[6].picks.push({ id: 'comp-b', season: 2027, round: 3, originalOwner: 6, currentOwner: 6, compensatory: true });
    const { created, ambiguities } = planRollingPickHorizon({ teams, year: 2026, rounds: ROUNDS });
    expect(ambiguities).toEqual([]);
    expect(created.filter((p) => p.season === 2027 && p.round === 3)).toHaveLength(TEAM_COUNT);
    const after = attach(teams, created);
    expect(allPicks(after).filter((p) => p.id === 'comp-a' || p.id === 'comp-b')).toHaveLength(2);
    expect(validatePickOwnership({ teams: after }).valid).toBe(true);
  });

  it('suffixes a generated id that collides with any existing id (spent records included)', () => {
    const teams = league([2026]);
    teams[3].picks.push({ id: 'pick-2027-r1-t0', season: 2020, round: 1, originalOwner: 3, currentOwner: 3 });
    teams[3].picks.push({ id: 'pick-2027-r1-t0-2', season: 2021, round: 1, originalOwner: 3, currentOwner: 3 });
    const { created } = planRollingPickHorizon({ teams, year: 2026, rounds: ROUNDS });
    const t0 = created.find((p) => p.season === 2027 && p.round === 1 && p.originalOwner === 0);
    expect(t0.id).toBe('pick-2027-r1-t0-3');
    const ids = [...allPicks(teams).map((p) => p.id), ...created.map((p) => p.id)];
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('reads the legacy `year` field and the `originalTeamId` alias without mutating records', () => {
    const teams = league([2026]);
    for (const team of teams) {
      team.picks.push(...Array.from({ length: ROUNDS }, (_, r) => ({
        id: `legacy-${team.id}-${r + 1}`, year: 2027, round: r + 1, originalTeamId: team.id, currentOwner: team.id,
      })));
    }
    const before = JSON.stringify(teams);
    const { created, ambiguities } = planRollingPickHorizon({ teams, year: 2026, rounds: ROUNDS });
    expect(ambiguities).toEqual([]);
    expect(created.every((p) => p.season === 2028)).toBe(true);
    expect(JSON.stringify(teams)).toBe(before);
  });

  it('normalizes team ids canonically (3 and "3" are one team)', () => {
    const teams = league([2026, 2027]);
    for (const p of teams[3].picks) p.originalOwner = '3';
    const { ambiguities, created } = planRollingPickHorizon({ teams, year: 2026, rounds: ROUNDS });
    expect(ambiguities).toEqual([]);
    expect(created.every((p) => p.season === 2028)).toBe(true);
  });
});

describe('planRollingPickHorizon: fail closed on ambiguity', () => {
  it('reports a partial round and creates nothing for it', () => {
    const teams = league([2026, 2027]);
    teams[12].picks = teams[12].picks.filter((p) => !(p.season === 2027 && p.round === 4));
    const { created, ambiguities } = planRollingPickHorizon({ teams, year: 2026, rounds: ROUNDS });
    expect(ambiguities).toEqual([
      expect.objectContaining({ season: 2027, round: 4, reason: 'partial_round', missingOriginalTeamIds: [12] }),
    ]);
    expect(created.some((p) => p.season === 2027)).toBe(false);
    expect(created.filter((p) => p.season === 2028)).toHaveLength(TEAM_COUNT * ROUNDS);
  });

  it('reports a regular record without an original team and creates nothing for that round', () => {
    const teams = league([2026]);
    teams[7].picks.push({ id: 'orphan', season: 2028, round: 2, currentOwner: 7 });
    const before = JSON.stringify(teams);
    const { created, ambiguities } = planRollingPickHorizon({ teams, year: 2026, rounds: ROUNDS });
    expect(ambiguities).toEqual([
      expect.objectContaining({ season: 2028, round: 2, reason: 'missing_original_owner', pickIds: ['orphan'] }),
    ]);
    expect(created.some((p) => p.season === 2028 && p.round === 2)).toBe(false);
    // Every other 2027/2028 round is still generated.
    expect(created).toHaveLength(2 * TEAM_COUNT * ROUNDS - TEAM_COUNT);
    expect(JSON.stringify(teams)).toBe(before);
  });

  it('reports duplicate regular records and an original team outside the league', () => {
    const teams = league([2026, 2027, 2028]);
    teams[2].picks.push(regularPick(2, 2027, 5, { id: 'dup' }));
    teams[2].picks.push(regularPick(99, 2028, 6, { id: 'ghost', currentOwner: 2 }));
    const { created, ambiguities } = planRollingPickHorizon({ teams, year: 2026, rounds: ROUNDS });
    expect(created).toEqual([]);
    expect(ambiguities.map((a) => [a.season, a.round, a.reason])).toEqual([
      [2027, 5, 'duplicate_regular_pick'],
      [2028, 6, 'unknown_original_owner'],
    ]);
  });

  it('a generated season maps 1:1 onto a draft board', () => {
    const teams = league([]);
    const after = attach(teams, planRollingPickHorizon({ teams, year: 2026, rounds: ROUNDS }).created);
    const { slots } = resolveDraftSlotsFromInventory({ teams: after, season: 2027, rounds: ROUNDS, draftOrder: after.map((t) => t.id) });
    expect(slots).toHaveLength(TEAM_COUNT * ROUNDS);
  });
});

describe('planRollingPickHorizon: rolling progression', () => {
  it('keeps exactly {Y, Y+1, Y+2} available as the league year advances, without duplicates', () => {
    let teams = league([2026, 2027, 2028]);
    for (let year = 2027; year <= 2036; year++) {
      const plan = planRollingPickHorizon({ teams, year, rounds: ROUNDS });
      expect(plan.ambiguities).toEqual([]);
      expect(plan.created).toHaveLength(TEAM_COUNT * ROUNDS); // exactly one new season per rollover
      expect(new Set(plan.created.map((p) => p.season))).toEqual(new Set([year + 2]));
      teams = attach(teams, plan.created);
      for (const season of [year, year + 1, year + 2]) expect(regularCount(teams, season)).toBe(TEAM_COUNT * ROUNDS);
      const ids = allPicks(teams).map((p) => p.id);
      expect(new Set(ids).size).toBe(ids.length);
      expect(validatePickOwnership({ teams }).valid).toBe(true);
    }
  });
});
