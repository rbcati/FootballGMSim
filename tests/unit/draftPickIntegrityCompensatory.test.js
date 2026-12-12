/**
 * validatePickOwnership and compensatory awards.
 *
 * A compensatory award carries (season, round, originalOwner = the awarded
 * team), so it always shares that key with the team's own regular pick in the
 * same round. Compensatory records are excluded from the regular-slot
 * (`duplicate_pick_identity`) map only; they are still checked for duplicate
 * ids and owner mismatches. getPickValueKey is unchanged for every caller.
 */
import { describe, expect, it } from 'vitest';
import { validatePickOwnership, getPickValueKey } from '../../src/core/trades/draftPickIntegrity.js';

const regular = (teamId, season, round, extra = {}) => ({
  id: `r-${teamId}-${season}-${round}`, season, round, originalOwner: teamId, currentOwner: teamId, isCompensatory: false, ...extra,
});
const comp = (teamId, season, round, id, extra = {}) => ({
  id, season, round, originalOwner: teamId, currentOwner: teamId, isCompensatory: true, ...extra,
});
const codes = (result) => result.errors.map((e) => e.code);

describe('validatePickOwnership: compensatory picks', () => {
  it('a compensatory award does not collide with the same team regular pick in that round', () => {
    const teams = [{ id: 3, picks: [regular(3, 2027, 3), comp(3, 2027, 3, 'c1')] }];
    expect(validatePickOwnership({ teams })).toEqual({ valid: true, errors: [] });
  });

  it('two compensatory awards in one round for one team do not collide either (canonical and legacy flag)', () => {
    const teams = [{ id: 3, picks: [regular(3, 2027, 5), comp(3, 2027, 5, 'c1'), { ...comp(3, 2027, 5, 'c2'), isCompensatory: undefined, compensatory: true }] }];
    expect(validatePickOwnership({ teams }).valid).toBe(true);
  });

  it('still reports a compensatory pick held by two teams (duplicate id)', () => {
    const teams = [
      { id: 1, picks: [comp(1, 2027, 4, 'dup-comp')] },
      { id: 2, picks: [comp(1, 2027, 4, 'dup-comp', { currentOwner: 2 })] },
    ];
    expect(codes(validatePickOwnership({ teams }))).toEqual(['duplicate_pick_id']);
  });

  it('still reports a compensatory pick whose currentOwner disagrees with its holder', () => {
    const teams = [{ id: 1, picks: [comp(1, 2027, 4, 'c', { currentOwner: 7 })] }];
    expect(codes(validatePickOwnership({ teams }))).toEqual(['pick_owner_mismatch']);
  });

  it('still reports two REGULAR records for one slot', () => {
    const teams = [
      { id: 1, picks: [regular(1, 2027, 2)] },
      { id: 2, picks: [regular(1, 2027, 2, { id: 'other', currentOwner: 2 })] },
    ];
    expect(codes(validatePickOwnership({ teams }))).toEqual(['duplicate_pick_identity']);
  });

  it('treats 3 and "3" as one original team in the regular-slot map', () => {
    const teams = [
      { id: 3, picks: [regular(3, 2027, 1)] },
      { id: 4, picks: [regular('3', 2027, 1, { id: 'string-owner', currentOwner: 4 })] },
    ];
    expect(codes(validatePickOwnership({ teams }))).toEqual(['duplicate_pick_identity']);
  });

  it('getPickValueKey is unchanged (compensatory picks share the key)', () => {
    expect(getPickValueKey(comp(3, 2027, 3, 'c'))).toBe('2027-3-3');
    expect(getPickValueKey(regular(3, 2027, 3))).toBe('2027-3-3');
  });
});
