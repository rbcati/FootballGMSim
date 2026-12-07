/**
 * STATE_UPDATE deltas must carry draft-pick inventory changes.
 *
 * serializeLeagueDelta decides whether to resend `teams` by comparing a fixed
 * list of team fields. `team.picks` was not among them, so a change that moved
 * only picks (a picks-for-picks trade, a commissioner reassignment, a
 * compensatory award) produced a delta without `teams`, and the UI kept showing
 * the old owner until the next full reload.
 */
import { describe, expect, it } from 'vitest';
import { serializeLeagueDelta, applyLeagueDelta } from '../../src/worker/serialization.js';

const pick = (id, season, round, originalOwner, currentOwner = originalOwner, extra = {}) => ({
  id, season, round, originalOwner, currentOwner, isCompensatory: false, compensatoryForName: null, ...extra,
});

function league(teamPicks) {
  return {
    year: 2025,
    phase: 'regular',
    teams: Object.entries(teamPicks).map(([id, picks]) => ({
      id: Number(id), abbr: `T${id}`, wins: 0, losses: 0, ties: 0, capUsed: 100, deadCap: 0, ovr: 70,
      fanApproval: 50, rosterCount: 1, roster: [{ id: `p${id}`, contract: { years: 2, baseAnnual: 1 } }], picks,
    })),
  };
}

const BUF = 0;
const ARI = 28;
const baseline = () => league({
  [BUF]: [pick('buf-2025-7', 2025, 7, BUF), pick('buf-2026-7', 2026, 7, BUF)],
  [ARI]: [pick('ari-2025-7', 2025, 7, ARI), pick('ari-2026-7', 2026, 7, ARI)],
});
const holders = (state, id) => state.teams.filter((t) => t.picks.some((pk) => pk.id === id)).map((t) => t.id);

describe('serializeLeagueDelta transports pick inventory changes', () => {
  it('resends teams when a trade moves only a pick, and the UI sees the new owner', () => {
    const before = baseline();
    const after = structuredClone(before);
    const [moved] = after.teams[0].picks.splice(1, 1);
    after.teams[1].picks.push({ ...moved, currentOwner: ARI });

    const { delta } = serializeLeagueDelta(after, before);
    expect(delta.teams).toEqual(after.teams);
    const ui = applyLeagueDelta(before, delta);
    expect(holders(ui, 'buf-2026-7')).toEqual([ARI]);
    expect(ui.teams[1].picks.find((pk) => pk.id === 'buf-2026-7')).toMatchObject({ originalOwner: BUF, currentOwner: ARI });
    expect(ui.teams[0].picks.map((pk) => pk.id)).toEqual(['buf-2025-7']);
  });

  it('resends teams when only a pick record\'s currentOwner changes in place', () => {
    const before = baseline();
    const after = structuredClone(before);
    after.teams[0].picks[0] = { ...after.teams[0].picks[0], currentOwner: ARI };
    expect(serializeLeagueDelta(after, before).delta.teams).toEqual(after.teams);
  });

  it('resends teams when a compensatory pick is awarded', () => {
    const before = baseline();
    const after = structuredClone(before);
    after.teams[1].picks.push(pick('comp-1', 2025, 5, ARI, ARI, { isCompensatory: true, compensatoryForName: 'Departed WR' }));
    const { delta } = serializeLeagueDelta(after, before);
    expect(delta.teams).toEqual(after.teams);
    expect(applyLeagueDelta(before, delta).teams[1].picks.at(-1)).toMatchObject({ id: 'comp-1', isCompensatory: true });
  });

  it('resends teams when a team\'s pick list is added or emptied', () => {
    const before = baseline();
    const emptied = structuredClone(before);
    emptied.teams[0].picks = [];
    expect(serializeLeagueDelta(emptied, before).delta.teams).toEqual(emptied.teams);
    const missing = structuredClone(before);
    delete missing.teams[0].picks;
    expect(serializeLeagueDelta(before, missing).delta.teams).toEqual(before.teams);
  });

  it('keeps teams out of the delta when the inventory is unchanged (fresh but equal records)', () => {
    const before = baseline();
    expect(serializeLeagueDelta(structuredClone(before), before).delta.teams).toBeUndefined();
  });
});
