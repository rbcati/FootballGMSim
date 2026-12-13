/**
 * PR E — projected rookie cap reserve before the draft exists (free agency).
 * Display-only metadata; must be deterministic and use exactly the same dollar
 * math as computeRookieCapReserve for the same slot map.
 */
import { describe, expect, it } from 'vitest';
import {
  buildPreDraftSlotOrder,
  computeProjectedRookieCapReserve,
  computeRookieCapReserve,
  getRookieScaleConfig,
  projectPreDraftOverallByPickId,
} from '../../src/core/contracts/rookieScaleConfig.js';
import { computeUserRookieCapReserveForFreeAgency } from '../../src/worker/handlers/freeAgencyHandlers.js';

const TEAMS = Array.from({ length: 32 }, (_, id) => ({
  id,
  // Distinct records; team 0 (Buffalo) is the WORST team, team 31 the best.
  wins: Math.min(17, Math.floor(id / 2)),
  losses: 17 - Math.min(17, Math.floor(id / 2)),
  ties: 0,
  ptsFor: 300 + id * 3,
  ptsAgainst: 400,
}));

function picksFor(teamId, season, { extra = [] } = {}) {
  const own = [1, 2, 3, 4, 5, 6, 7].map((round) => ({
    id: `pk-${season}-${teamId}-${round}`, season, round, originalOwner: teamId, currentOwner: teamId,
  }));
  return [...own, ...extra];
}

describe('buildPreDraftSlotOrder', () => {
  it('orders worst record first and is deterministic (no lottery)', () => {
    const order = buildPreDraftSlotOrder(TEAMS);
    expect(order).toHaveLength(32);
    expect(order[0]).toBe(0);
    expect(order[31]).toBe(31);
    // Shuffled input gives the identical order.
    const shuffled = [...TEAMS].reverse();
    expect(buildPreDraftSlotOrder(shuffled)).toEqual(order);
    expect(buildPreDraftSlotOrder(TEAMS)).toEqual(order);
  });

  it('breaks record ties by point differential, then team id', () => {
    const tied = [
      { id: 7, wins: 8, losses: 9, ptsFor: 300, ptsAgainst: 310 },
      { id: 3, wins: 8, losses: 9, ptsFor: 300, ptsAgainst: 310 },
      { id: 5, wins: 8, losses: 9, ptsFor: 280, ptsAgainst: 310 },
    ];
    expect(buildPreDraftSlotOrder(tied)).toEqual([5, 3, 7]);
  });
});

describe('computeProjectedRookieCapReserve', () => {
  const config = getRookieScaleConfig({ draftLeagueYear: 2027 });
  const slotOrderTeamIds = buildPreDraftSlotOrder(TEAMS);

  it('equals computeRookieCapReserve fed the exact same fixed slot map (deterministic parity)', () => {
    const traded = { id: 'pk-2026-12-1', season: 2026, round: 1, originalOwner: 12, currentOwner: 0 };
    const comp = { id: 'comp-2026-0-3', season: 2026, round: 3, originalOwner: 0, currentOwner: 0, isCompensatory: true };
    const nextYear = { id: 'pk-2027-0-1', season: 2027, round: 1, originalOwner: 0, currentOwner: 0 };
    const picks = picksFor(0, 2026, { extra: [traded, comp, nextYear] });

    const projected = computeProjectedRookieCapReserve({ teamId: 0, picks, draftSeason: 2026, slotOrderTeamIds, config });

    const seasonPicks = picks.filter((p) => p.season === 2026).map((p) => ({ ...p, teamId: 0 }));
    const fixedSlots = projectPreDraftOverallByPickId({ picks: seasonPicks, slotOrderTeamIds });
    const direct = computeRookieCapReserve({ teamId: 0, picks: seasonPicks, draftSeason: 2026, projectedOverallByPickId: fixedSlots, config });

    expect(projected.reserveCurrentYear).toBe(direct.reserveCurrentYear);
    expect(projected.reserveByPick).toEqual(direct.reserveByPick);
    expect(projected.projectedOverallByPickId).toEqual(fixedSlots);
    // Next season's pick is not part of the upcoming draft.
    expect(projected.reserveByPick.some((r) => r.pickId === 'pk-2027-0-1')).toBe(false);
    expect(projected.reserveCurrentYear).toBeGreaterThan(0);
    // Same input, same answer.
    expect(computeProjectedRookieCapReserve({ teamId: 0, picks, draftSeason: 2026, slotOrderTeamIds, config })).toEqual(projected);
  });

  it('slots each pick by its ORIGINAL owner; compensatory picks go to the end of their round', () => {
    const slots = projectPreDraftOverallByPickId({
      picks: [
        { id: 'a', round: 1, originalOwner: 0 },
        { id: 'b', round: 1, originalOwner: 31 },
        { id: 'c', round: 2, originalOwner: 1 },
        { id: 'd', round: 3, originalOwner: 0, isCompensatory: true },
      ],
      slotOrderTeamIds,
    });
    expect(slots).toEqual({ a: 1, b: 32, c: 32 + slotOrderTeamIds.indexOf(1) + 1, d: 96 });
  });

  it('a worse team holds a larger reserve than a better team (sanity)', () => {
    const worst = computeProjectedRookieCapReserve({ teamId: 0, picks: picksFor(0, 2026), draftSeason: 2026, slotOrderTeamIds, config });
    const best = computeProjectedRookieCapReserve({ teamId: 31, picks: picksFor(31, 2026), draftSeason: 2026, slotOrderTeamIds, config });
    expect(worst.reserveCurrentYear).toBeGreaterThan(best.reserveCurrentYear);
  });
});

describe('computeUserRookieCapReserveForFreeAgency (FA payload, display-only)', () => {
  const team = { id: 0, picks: picksFor(0, 2026) };
  const meta = { userTeamId: 0, year: 2026, phase: 'free_agency', draftState: null, economy: null };

  it('projects the reserve during free agency when no draft exists', () => {
    const value = computeUserRookieCapReserveForFreeAgency({ meta, team, teams: TEAMS });
    const expected = computeProjectedRookieCapReserve({
      teamId: 0, picks: team.picks, draftSeason: 2026,
      slotOrderTeamIds: buildPreDraftSlotOrder(TEAMS),
      config: getRookieScaleConfig({ draftLeagueYear: 2027, economy: null }),
    }).reserveCurrentYear;
    expect(value).toBe(expected);
    expect(value).toBeGreaterThan(0);
  });

  it('is 0 in-season (the class signs into next league year) and when the team is unknown', () => {
    expect(computeUserRookieCapReserveForFreeAgency({ meta: { ...meta, phase: 'regular' }, team, teams: TEAMS })).toBe(0);
    expect(computeUserRookieCapReserveForFreeAgency({ meta, team: null, teams: TEAMS })).toBe(0);
  });

  it('uses the real draft slots once the draft is generated', () => {
    const draftPicks = [
      { id: 'd1', teamId: 0, overall: 3, round: 1 },
      { id: 'd2', teamId: 0, overall: 40, round: 2, playerId: 'used' },
      { id: 'd3', teamId: 5, overall: 1, round: 1 },
    ];
    const value = computeUserRookieCapReserveForFreeAgency({ meta: { ...meta, phase: 'draft', draftState: { picks: draftPicks } }, team, teams: TEAMS });
    const expected = computeRookieCapReserve({ teamId: 0, picks: draftPicks, draftSeason: 2026, config: getRookieScaleConfig({ draftLeagueYear: 2027 }) }).reserveCurrentYear;
    expect(value).toBe(expected);
  });
});
