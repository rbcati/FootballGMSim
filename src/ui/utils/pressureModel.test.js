import { describe, expect, it } from 'vitest';
import { deriveFranchisePressure } from './pressureModel.js';

function makeLeague(overrides = {}) {
  return {
    week: 12,
    phase: 'regular',
    userTeamId: 1,
    ownerApproval: 44,
    ownerGoals: [{ type: 'win_games', target: 10, current: 6, description: 'Win 10 games' }],
    teams: [
      {
        id: 1,
        wins: 5,
        losses: 7,
        capRoom: 34,
        fanApproval: 48,
        recentResults: ['W', 'L', 'L', 'L'],
        roster: [
          { pos: 'QB', age: 23, ovr: 74 },
          { pos: 'WR', age: 27, ovr: 90 },
          { pos: 'DL', age: 30, ovr: 86 },
        ],
      },
    ],
    ...overrides,
  };
}

describe('deriveFranchisePressure', () => {
  it('builds distinct owner/fan/media layers with reasons', () => {
    const pressure = deriveFranchisePressure(makeLeague(), { direction: 'contender', intel: { expiringStarters: 3 } });
    expect(pressure.owner.state).toBeTruthy();
    expect(pressure.fans.state).toBeTruthy();
    expect(pressure.media.state).toBeTruthy();
    expect(pressure.owner.reasons.length).toBeGreaterThan(0);
    expect(pressure.fans.reasons.length).toBeGreaterThan(0);
    expect(pressure.media.reasons.length).toBeGreaterThan(0);
    expect(pressure.directives.length).toBeGreaterThan(0);
  });

  it('stays deterministic for same input', () => {
    const a = deriveFranchisePressure(makeLeague(), { direction: 'balanced', intel: { expiringStarters: 0 } });
    const b = deriveFranchisePressure(makeLeague(), { direction: 'balanced', intel: { expiringStarters: 0 } });
    expect(a).toEqual(b);
  });

  const withRecord = (record, over = {}) => {
    const base = makeLeague({ ownerApproval: 70, week: 1, ...over });
    return { ...base, teams: [{ ...base.teams[0], capRoom: 5, recentResults: [], ...record }] };
  };

  it.each(['balanced', 'contender', 'rebuilding'])('does not judge a %s owner target at 0-0', (direction) => {
    const { owner, media, context } = deriveFranchisePressure(withRecord({ wins: 0, losses: 0 }), { direction });
    expect(owner).toMatchObject({ score: 70, state: 'Stable' });
    expect(owner.reasons).not.toContain('Missed owner win target');
    expect(owner.reasons).not.toContain('Beating ownership expectations');
    expect(media.reasons).not.toContain('Media questions contender underperformance');
    expect(context.winPct).toBe(context.expectedWinPct);
  });

  it('still applies the penalty once a game has been lost', () => {
    const { owner } = deriveFranchisePressure(withRecord({ wins: 0, losses: 1 }));
    expect(owner.score).toBe(58);
    expect(owner.reasons).toContain('Missed owner win target');
  });
});
