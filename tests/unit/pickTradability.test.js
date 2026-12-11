/**
 * PR B — spent and past-season draft picks are never tradable.
 *
 * Unit coverage for the shared predicate (core/draft/pickTradability.js):
 * season rules, active-draft board matching (by inventoryPickId, legacy
 * compensatory id, legacy regular key), fail-closed zero/ambiguous matches,
 * trade-side validation (ownership by holder, duplicates, overlap) and the
 * round-1 trade-up sweetener selector.
 */
import { describe, expect, it } from 'vitest';
import {
  PICK_UNTRADABLE_REASONS as R,
  buildPickTradabilityContext,
  filterTradablePicks,
  getPickTradability,
  isPickTradable,
  resolvePickSeason,
  selectTradeUpFuturePicks,
  validateTradePickSides,
} from '../../src/core/draft/pickTradability.js';
import * as integrity from '../../src/core/trades/draftPickIntegrity.js';

const YEAR = 2026;
const pick = (over = {}) => ({ id: 'p', season: YEAR, round: 1, originalOwner: 3, currentOwner: 3, isCompensatory: false, ...over });
const slot = (over = {}) => ({ season: YEAR, round: 1, originalTeamId: 3, teamId: 3, playerId: null, ...over });
const ctxNoDraft = () => buildPickTradabilityContext({ year: YEAR, draftState: null });
const ctxDraft = (picks) => buildPickTradabilityContext({ year: YEAR, draftState: { picks, currentPickIndex: 0 } });

describe('getPickTradability — season rules', () => {
  it('past season is not tradable', () => {
    expect(getPickTradability(pick({ season: 2025 }), ctxNoDraft())).toEqual({ tradable: false, reason: R.PAST_SEASON });
  });

  it('future season is tradable, with or without an active draft', () => {
    expect(getPickTradability(pick({ season: 2027 }), ctxNoDraft())).toEqual({ tradable: true, reason: null });
    expect(getPickTradability(pick({ season: 2028 }), ctxDraft([slot({ inventoryPickId: 'other', playerId: 'x' })]))).toEqual({ tradable: true, reason: null });
  });

  it('current season with no draft started (draftState null) is tradable — pre-draft, not post-draft', () => {
    expect(getPickTradability(pick(), ctxNoDraft())).toEqual({ tradable: true, reason: null });
    expect(getPickTradability(pick(), buildPickTradabilityContext({ year: YEAR, phase: 'preseason' }))).toEqual({ tradable: true, reason: null });
    expect(getPickTradability(pick(), buildPickTradabilityContext({ year: YEAR, draftState: { picks: [] } }))).toEqual({ tradable: true, reason: null });
  });

  it('legacy `year` field is read when `season` is missing', () => {
    const { season: _s, ...legacy } = pick();
    expect(resolvePickSeason({ ...legacy, year: 2025 })).toBe(2025);
    expect(getPickTradability({ ...legacy, year: 2025 }, ctxNoDraft()).reason).toBe(R.PAST_SEASON);
    expect(getPickTradability({ ...legacy, year: 2027 }, ctxNoDraft()).tradable).toBe(true);
  });

  it('missing or non-finite season fails closed', () => {
    const { season: _s, ...noSeason } = pick();
    expect(getPickTradability(noSeason, ctxNoDraft())).toEqual({ tradable: false, reason: R.MISSING_SEASON });
    expect(getPickTradability(pick({ season: 'soon' }), ctxNoDraft())).toEqual({ tradable: false, reason: R.MISSING_SEASON });
    expect(getPickTradability(pick({ season: null, year: undefined }), ctxNoDraft()).reason).toBe(R.MISSING_SEASON);
  });

  it('an unknown league year fails closed', () => {
    expect(getPickTradability(pick({ season: 2030 }), buildPickTradabilityContext({}))).toEqual({ tradable: false, reason: R.UNKNOWN_LEAGUE_YEAR });
    expect(getPickTradability(pick({ season: 2030 }), undefined).tradable).toBe(false);
  });
});

describe('getPickTradability — active draft board', () => {
  it('matched by inventoryPickId: unused slot tradable, used slot not', () => {
    const ctx = ctxDraft([slot({ inventoryPickId: 'a', playerId: 'drafted' }), slot({ inventoryPickId: 'b', originalTeamId: 4 })]);
    expect(getPickTradability(pick({ id: 'a' }), ctx)).toEqual({ tradable: false, reason: R.USED_IN_DRAFT });
    expect(getPickTradability(pick({ id: 'b', originalOwner: 4 }), ctx)).toEqual({ tradable: true, reason: null });
  });

  it('zero matches fail closed (unmatched_in_draft)', () => {
    const ctx = ctxDraft([slot({ inventoryPickId: 'a' })]);
    expect(getPickTradability(pick({ id: 'voided-round-9', round: 9 }), ctx)).toEqual({ tradable: false, reason: R.UNMATCHED_IN_DRAFT });
  });

  it('ambiguous matches fail closed (ambiguous_in_draft)', () => {
    const ctx = ctxDraft([slot({ inventoryPickId: 'dup' }), slot({ inventoryPickId: 'dup', round: 2 })]);
    expect(getPickTradability(pick({ id: 'dup' }), ctx)).toEqual({ tradable: false, reason: R.AMBIGUOUS_IN_DRAFT });
    // Two legacy regular slots for the same (season, round, original team).
    const legacy = ctxDraft([slot({ id: '2026-1-3-1' }), slot({ id: '2026-1-3-2' })]);
    expect(getPickTradability(pick({ id: 'x' }), legacy)).toEqual({ tradable: false, reason: R.AMBIGUOUS_IN_DRAFT });
  });

  it('legacy regular slots (no inventoryPickId) match by (season, round, originalTeamId)', () => {
    const ctx = ctxDraft([
      slot({ id: '2026-1-3-1', round: 1, originalTeamId: 3, playerId: 'p1' }),
      slot({ id: '2026-2-3-33', round: 2, originalTeamId: 3 }),
      slot({ id: '2026-1-5-5', round: 1, originalTeamId: 5, teamId: 3 }), // traded to team 3
    ]);
    expect(getPickTradability(pick({ id: 'r1', round: 1 }), ctx).reason).toBe(R.USED_IN_DRAFT);
    expect(getPickTradability(pick({ id: 'r2', round: 2 }), ctx).tradable).toBe(true);
    expect(getPickTradability(pick({ id: 'r1-via5', round: 1, originalOwner: 5, currentOwner: 3 }), ctx).tradable).toBe(true);
    expect(getPickTradability(pick({ id: 'r3', round: 3 }), ctx).reason).toBe(R.UNMATCHED_IN_DRAFT);
  });

  it('legacy compensatory slots match by their own id (always the pick id)', () => {
    const ctx = ctxDraft([slot({ id: 'comp-1', isCompensatory: true, round: 3, playerId: 'p9' }), slot({ id: 'comp-2', isCompensatory: true, round: 4 })]);
    expect(getPickTradability(pick({ id: 'comp-1', isCompensatory: true, round: 3 }), ctx).reason).toBe(R.USED_IN_DRAFT);
    expect(getPickTradability(pick({ id: 'comp-2', isCompensatory: true, round: 4 }), ctx).tradable).toBe(true);
  });

  it('a completed board (every slot used, year not yet rolled) leaves no current-season pick tradable', () => {
    const ctx = ctxDraft([slot({ inventoryPickId: 'a', playerId: 1 }), slot({ inventoryPickId: 'b', originalTeamId: 4, playerId: 2 })]);
    expect(filterTradablePicks([pick({ id: 'a' }), pick({ id: 'b', originalOwner: 4 }), pick({ id: 'f', season: 2027 })], ctx).map((p) => p.id)).toEqual(['f']);
  });
});

describe('filterTradablePicks / isPickTradable / re-exports', () => {
  it('keeps order and drops nulls and untradable records', () => {
    const ctx = ctxNoDraft();
    const list = [pick({ id: 'a', season: 2027 }), null, pick({ id: 'b', season: 2024 }), pick({ id: 'c' })];
    expect(filterTradablePicks(list, ctx).map((p) => p.id)).toEqual(['a', 'c']);
    expect(isPickTradable(list[2], ctx)).toBe(false);
    expect(filterTradablePicks(undefined, ctx)).toEqual([]);
  });

  it('draftPickIntegrity re-exports the predicate', () => {
    expect(integrity.getPickTradability).toBe(getPickTradability);
    expect(integrity.filterTradablePicks).toBe(filterTradablePicks);
    expect(integrity.buildPickTradabilityContext).toBe(buildPickTradabilityContext);
  });
});

describe('validateTradePickSides', () => {
  const teams = [
    { id: 0, picks: [pick({ id: 'u-27-1', season: 2027, originalOwner: 0, currentOwner: 0 }), pick({ id: 'u-25-1', season: 2025, originalOwner: 0, currentOwner: 0 })] },
    // Stale currentOwner (names team 0) but HELD by team 1: team 1 owns it.
    { id: 1, picks: [pick({ id: 'a-27-2', season: 2027, round: 2, originalOwner: 1, currentOwner: 1 }), pick({ id: 'stale', season: 2027, round: 3, originalOwner: 0, currentOwner: 0 })] },
  ];
  const base = { teams, fromTeamId: 0, toTeamId: 1, tradabilityContext: ctxNoDraft() };

  it('accepts owned, tradable, unique picks', () => {
    expect(validateTradePickSides({ ...base, offeringPickIds: ['u-27-1'], receivingPickIds: ['a-27-2'] })).toMatchObject({ ok: true });
    expect(validateTradePickSides({ ...base })).toMatchObject({ ok: true });
  });

  it('rejects a spent / past-season pick on either side', () => {
    expect(validateTradePickSides({ ...base, offeringPickIds: ['u-25-1'] })).toMatchObject({ ok: false, code: 'pick_past_season', pickId: 'u-25-1' });
    const aiPast = [...teams.slice(0, 1), { ...teams[1], picks: [...teams[1].picks, pick({ id: 'a-24-1', season: 2024, originalOwner: 1 })] }];
    expect(validateTradePickSides({ ...base, teams: aiPast, receivingPickIds: ['a-24-1'] })).toMatchObject({ ok: false, code: 'pick_past_season' });
  });

  it('ownership is the holding team, never a stale currentOwner', () => {
    expect(validateTradePickSides({ ...base, offeringPickIds: ['stale'] })).toMatchObject({ ok: false, code: 'pick_not_owned' });
    expect(validateTradePickSides({ ...base, receivingPickIds: ['stale'] })).toMatchObject({ ok: true });
    expect(validateTradePickSides({ ...base, offeringPickIds: ['a-27-2'] })).toMatchObject({ ok: false, code: 'pick_not_owned' });
  });

  it('rejects unknown ids, null ids, duplicates within a side and the same id on both sides', () => {
    expect(validateTradePickSides({ ...base, offeringPickIds: ['up_1_123'] })).toMatchObject({ ok: false, code: 'pick_not_found' });
    expect(validateTradePickSides({ ...base, offeringPickIds: [null] })).toMatchObject({ ok: false, code: 'pick_null_id' });
    expect(validateTradePickSides({ ...base, offeringPickIds: ['u-27-1', 'u-27-1'] })).toMatchObject({ ok: false, code: 'pick_duplicate' });
    expect(validateTradePickSides({ ...base, receivingPickIds: ['a-27-2', 'a-27-2'] })).toMatchObject({ ok: false, code: 'pick_duplicate' });
    expect(validateTradePickSides({ ...base, offeringPickIds: ['u-27-1'], receivingPickIds: ['u-27-1'] })).toMatchObject({ ok: false, code: 'pick_both_sides' });
  });

  it('reasons are specific and readable', () => {
    const res = validateTradePickSides({ ...base, offeringPickIds: ['u-25-1'], describePick: (pk) => `the ${pk.season} 1st-round pick` });
    expect(res.reason).toBe('Trade blocked: the 2025 1st-round pick belongs to a draft that has already happened.');
    const used = validateTradePickSides({
      ...base,
      teams: [{ id: 0, picks: [pick({ id: 'cur', originalOwner: 0 })] }, { id: 1, picks: [] }],
      offeringPickIds: ['cur'],
      tradabilityContext: ctxDraft([slot({ inventoryPickId: 'cur', originalTeamId: 0, playerId: 'z' })]),
    });
    expect(used).toMatchObject({ ok: false, code: 'pick_used_in_draft' });
    expect(used.reason).toMatch(/already been used in this draft/);
  });
});

describe('selectTradeUpFuturePicks (round-1 trade-up sweeteners)', () => {
  it('returns only tradable round 2–3 picks of a later draft, owned by the holding team', () => {
    const teams = [
      { id: 7, picks: [
        pick({ id: 'cur-r2', season: YEAR, round: 2, originalOwner: 7, currentOwner: 7 }),
        pick({ id: 'past-r2', season: 2025, round: 2, originalOwner: 7, currentOwner: 7 }),
        pick({ id: 'fut-r1', season: 2027, round: 1, originalOwner: 7, currentOwner: 7 }),
        pick({ id: 'fut-r2', season: 2027, round: 2, originalOwner: 7, currentOwner: 7 }),
        pick({ id: 'fut-r4', season: 2027, round: 4, originalOwner: 7, currentOwner: 7 }),
        // stale fields say team 9 — team 7 holds it
        { ...pick({ id: 'fut-r3-stale', season: 2028, round: 3, originalOwner: 9 }), currentOwner: 9, teamId: 9, currentTeamId: 9 },
      ] },
    ];
    const out = selectTradeUpFuturePicks(teams, { year: YEAR, draftState: null });
    expect(out.map((p) => p.id).sort()).toEqual(['fut-r2', 'fut-r3-stale']);
    for (const pk of out) expect(pk).toMatchObject({ currentOwner: 7, teamId: 7, currentTeamId: 7 });
    // Inputs are not mutated.
    expect(teams[0].picks.find((p) => p.id === 'fut-r3-stale').currentOwner).toBe(9);
  });

  it('is empty when the league year is unknown', () => {
    expect(selectTradeUpFuturePicks([{ id: 1, picks: [pick({ season: 2030, round: 2 })] }], {})).toEqual([]);
  });
});
