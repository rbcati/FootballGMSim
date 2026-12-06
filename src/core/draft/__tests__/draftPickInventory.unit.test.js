import { describe, it, expect } from 'vitest';
import {
  DraftPickInventoryError,
  applyPickOwnershipRepairs,
  buildUngeneratedRegularPicks,
  findPickOwnershipRepairs,
  resolvePickOwner,
  resolveDraftSlotsFromInventory,
  verifyDraftSlotConservation,
} from '../draftPickInventory.js';

const SEASON = 2030;

function league(teamIds = [0, 1, 2, 3], rounds = 2) {
  return teamIds.map((id) => ({
    id,
    picks: Array.from({ length: rounds }, (_, i) => ({
      id: `p-${id}-${i + 1}`,
      season: SEASON,
      round: i + 1,
      originalOwner: id,
      currentOwner: id,
      isCompensatory: false,
    })),
  }));
}

/** Move a pick record between teams the way transferPickOwnership does. */
function trade(teams, pickId, toTeamId) {
  const from = teams.find((t) => t.picks.some((pk) => pk.id === pickId));
  const pick = from.picks.find((pk) => pk.id === pickId);
  from.picks = from.picks.filter((pk) => pk.id !== pickId);
  teams.find((t) => t.id === toTeamId).picks.push({ ...pick, currentOwner: toTeamId });
}

function expectCode(fn, code) {
  let caught = null;
  try { fn(); } catch (err) { caught = err; }
  expect(caught).toBeInstanceOf(DraftPickInventoryError);
  expect(caught.code).toBe(code);
}

describe('resolveDraftSlotsFromInventory', () => {
  it('slots each pick by id, drafting for currentOwner with originalTeamId provenance', () => {
    const teams = league();
    trade(teams, 'p-2-1', 0); // team 0 now holds two round-1 picks
    const { slots, audit } = resolveDraftSlotsFromInventory({ teams, season: SEASON, rounds: 2, draftOrder: [3, 2, 1, 0] });

    expect(slots).toHaveLength(8);
    expect(slots.map((s) => s.overall)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(slots[1]).toMatchObject({ id: '2030-1-2-2', inventoryPickId: 'p-2-1', round: 1, pickInRound: 2, teamId: 0, currentOwner: 0, originalTeamId: 2, isTraded: true });
    expect(slots[3]).toMatchObject({ id: '2030-1-0-4', inventoryPickId: 'p-0-1', teamId: 0, originalTeamId: 0, isTraded: false });
    expect(slots.filter((s) => s.round === 1 && s.teamId === 0)).toHaveLength(2);
    expect(slots.some((s) => s.round === 1 && s.teamId === 2)).toBe(false);
    expect(new Set(slots.map((s) => s.id)).size).toBe(8);
    expect(new Set(slots.map((s) => s.inventoryPickId)).size).toBe(8);
    expect(audit).toMatchObject({ inventoryCount: 8, slotCount: 8, tradedSlotCount: 1, voided: [] });
  });

  it('appends compensatory picks to their round by original team, then id, keeping their owner', () => {
    const teams = league();
    teams[1].picks.push({ id: 'comp-b', season: SEASON, round: 2, originalOwner: 1, currentOwner: 1, isCompensatory: true, compensatoryForName: 'X' });
    teams[3].picks.push({ id: 'comp-a', season: SEASON, round: 2, originalOwner: 1, currentOwner: 3, isCompensatory: true });
    // Legacy compensatory record without originalOwner: falls back to its owner.
    teams[0].picks.push({ id: 'comp-legacy', season: SEASON, round: 2, currentOwner: 0, isCompensatory: true });
    const { slots } = resolveDraftSlotsFromInventory({ teams, season: SEASON, rounds: 2, draftOrder: [0, 1, 2, 3] });
    const comps = slots.filter((s) => s.isCompensatory);
    expect(comps.map((s) => [s.id, s.teamId, s.originalTeamId, s.pickInRound])).toEqual([
      ['comp-legacy', 0, 0, 5],
      ['comp-a', 3, 1, 6],
      ['comp-b', 1, 1, 7],
    ]);
    expect(comps[2].compensatoryForName).toBe('X');
  });

  it('ignores other seasons and voids picks outside the configured rounds', () => {
    const teams = league([0, 1], 3);
    teams[0].picks.push({ id: 'future', season: SEASON + 1, round: 1, originalOwner: 0, currentOwner: 0 });
    const { slots, audit } = resolveDraftSlotsFromInventory({ teams, season: SEASON, rounds: 2, draftOrder: [0, 1] });
    expect(slots).toHaveLength(4);
    expect(audit.voided.map((v) => v.pickId).sort()).toEqual(['p-0-3', 'p-1-3']);
  });

  it('handles opaque team ids without collapsing them', () => {
    const teams = league(['opaque-a', 'opaque-b'], 1);
    trade(teams, 'p-opaque-a-1', 'opaque-b');
    const { slots } = resolveDraftSlotsFromInventory({ teams, season: SEASON, rounds: 1, draftOrder: ['opaque-a', 'opaque-b'] });
    expect(slots.map((s) => [s.inventoryPickId, s.teamId, s.originalTeamId])).toEqual([
      ['p-opaque-a-1', 'opaque-b', 'opaque-a'],
      ['p-opaque-b-1', 'opaque-b', 'opaque-b'],
    ]);
  });

  it('fails loudly on a pick id held twice', () => {
    const teams = league();
    teams[1].picks.push({ ...teams[0].picks[0], currentOwner: 1 });
    expectCode(() => resolveDraftSlotsFromInventory({ teams, season: SEASON, rounds: 2, draftOrder: [0, 1, 2, 3] }), 'duplicate_pick_id');
  });

  it('fails loudly on two regular picks for one (round, original team)', () => {
    const teams = league();
    teams[1].picks.push({ id: 'dup', season: SEASON, round: 1, originalOwner: 0, currentOwner: 1 });
    expectCode(() => resolveDraftSlotsFromInventory({ teams, season: SEASON, rounds: 2, draftOrder: [0, 1, 2, 3] }), 'duplicate_regular_pick');
  });

  it('fails loudly on a missing regular pick in a generated round', () => {
    const teams = league();
    teams[2].picks = teams[2].picks.filter((pk) => pk.round !== 1);
    expectCode(() => resolveDraftSlotsFromInventory({ teams, season: SEASON, rounds: 2, draftOrder: [0, 1, 2, 3] }), 'missing_regular_pick');
  });

  it('fails loudly on a regular pick whose original team is not in the draft order', () => {
    const teams = league();
    teams[0].picks.push({ id: 'ghost', season: SEASON, round: 1, originalOwner: 99, currentOwner: 0 });
    expectCode(() => resolveDraftSlotsFromInventory({ teams, season: SEASON, rounds: 2, draftOrder: [0, 1, 2, 3] }), 'unmatched_regular_pick');
  });

  it('fails loudly when currentOwner disagrees with the holding team', () => {
    const teams = league();
    teams[1].picks.push({ ...teams[0].picks[0] });
    teams[0].picks.shift();
    expectCode(() => resolveDraftSlotsFromInventory({ teams, season: SEASON, rounds: 2, draftOrder: [0, 1, 2, 3] }), 'pick_owner_mismatch');
  });

  it('fails loudly on an in-season record without an id', () => {
    const teams = league();
    teams[0].picks[0] = { ...teams[0].picks[0], id: undefined };
    expectCode(() => resolveDraftSlotsFromInventory({ teams, season: SEASON, rounds: 2, draftOrder: [0, 1, 2, 3] }), 'missing_pick_id');
  });
});

describe('inventory repair helpers', () => {
  it('resolves a missing currentOwner to the holding team before originalOwner', () => {
    expect(resolvePickOwner({ originalOwner: 4 }, 7)).toBe('7');
    expect(resolvePickOwner({ originalOwner: 4, currentOwner: null }, 7)).toBe('7');
    expect(resolvePickOwner({ originalOwner: 4, currentOwner: 5 }, 7)).toBe('5');
    expect(resolvePickOwner({ originalOwner: 4 }, null)).toBe('4');
  });

  it('slots a legacy record without currentOwner for the team holding it', () => {
    const teams = league([0, 1], 1);
    // Legacy AI-to-AI move: record keyed by teamId, never given currentOwner.
    const { currentOwner, ...legacy } = teams[0].picks[0];
    teams[0].picks = [];
    teams[1].picks.push({ ...legacy, currentTeamId: 1, teamId: 1 });
    const { slots } = resolveDraftSlotsFromInventory({ teams, season: SEASON, rounds: 1, draftOrder: [0, 1] });
    expect(slots[0]).toMatchObject({ inventoryPickId: 'p-0-1', teamId: 1, originalTeamId: 0, isTraded: true });
  });

  it('classifies legacy ownership records by the code path that produced them', () => {
    const teams = league([0, 1, 2], 1);
    const [a] = teams[0].picks;
    teams[0].picks = [];
    // AI-to-AI move without currentOwner rewrite (marker = holder).
    teams[1].picks.push({ ...a, currentTeamId: 1, teamId: 1 });
    // Commissioner reassignment in place: record left on team 2, owner says 0.
    teams[2].picks[0] = { ...teams[2].picks[0], currentOwner: 0 };
    // Record with no currentOwner at all.
    const { currentOwner, ...bare } = teams[1].picks[0];
    teams[1].picks[0] = bare;
    expect(findPickOwnershipRepairs(teams)).toEqual([
      { pickId: 'p-1-1', holderTeamId: 1, currentOwner: null, reason: 'missing_current_owner', resolvedOwner: 1 },
      { pickId: 'p-0-1', holderTeamId: 1, currentOwner: 0, reason: 'stale_current_owner', resolvedOwner: 1 },
      { pickId: 'p-2-1', holderTeamId: 2, currentOwner: 0, reason: 'unmoved_owner_reassignment', resolvedOwner: 0 },
    ]);
    const snapshot = JSON.stringify(teams);
    const repaired = applyPickOwnershipRepairs(teams);
    expect(JSON.stringify(teams)).toBe(snapshot); // inputs untouched
    expect(repaired.teams[0].picks.map((pk) => [pk.id, pk.currentOwner])).toEqual([['p-2-1', 0]]);
    expect(repaired.teams[1].picks.map((pk) => [pk.id, pk.currentOwner])).toEqual([['p-1-1', 1], ['p-0-1', 1]]);
    expect(repaired.teams[2].picks).toEqual([]);
    expect([...repaired.changedTeamIds].sort()).toEqual(['0', '1', '2']);
    expect(findPickOwnershipRepairs(repaired.teams)).toEqual([]);
  });

  it('leaves a reassignment to a team outside the league for the resolver to reject', () => {
    const teams = league([0, 1], 1);
    teams[1].picks[0] = { ...teams[1].picks[0], currentOwner: 99 };
    expect(findPickOwnershipRepairs(teams)).toEqual([]);
    expectCode(() => resolveDraftSlotsFromInventory({ teams, season: SEASON, rounds: 1, draftOrder: [0, 1] }), 'pick_owner_mismatch');
  });

  it('generates only rounds no team has any regular record for', () => {
    const teams = league([0, 1], 1);
    const created = buildUngeneratedRegularPicks({ teams, season: SEASON, rounds: 3, draftOrder: [0, 1] });
    expect(created.map((pk) => [pk.round, pk.originalOwner, pk.currentOwner])).toEqual([[2, 0, 0], [2, 1, 1], [3, 0, 0], [3, 1, 1]]);
    expect(new Set(created.map((pk) => pk.id)).size).toBe(4);
    // A partially present round is not "ungenerated": it is left to fail loudly.
    teams[1].picks = [];
    expect(buildUngeneratedRegularPicks({ teams, season: SEASON, rounds: 1, draftOrder: [0, 1] })).toEqual([]);
  });
});

describe('verifyDraftSlotConservation', () => {
  it('accepts a 1:1 mapping and reports every break of it', () => {
    expect(verifyDraftSlotConservation(['a', 'b'], [{ inventoryPickId: 'a' }, { inventoryPickId: 'b' }]).ok).toBe(true);
    const bad = verifyDraftSlotConservation(['a', 'b'], [{ inventoryPickId: 'a' }, { inventoryPickId: 'a' }, { inventoryPickId: 'c' }]);
    expect(bad.ok).toBe(false);
    expect(bad.problems).toEqual(expect.arrayContaining([
      'inventory pick a fills 2 slots',
      'slot for c has no inventory pick',
      'inventory pick b has no slot',
    ]));
  });
});
