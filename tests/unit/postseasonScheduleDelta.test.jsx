/**
 * Postseason display reads the authoritative schedule (PR #1809 stage 4).
 *
 * Reproduced: serializeLeagueDelta never carried `schedule`, so a week-18 ->
 * week-19 STATE_UPDATE delta was { _isDelta, week, phase } and the UI kept
 * the regular-season schedule from its last FULL_STATE. The "Play this week"
 * prompt showed the playoff opponent as "???" and League > Postseason said
 * "Playoff schedule not generated yet" through every playoff round.
 *
 * Display only: the bracket authority (core/playoffs/playoffBracket.js) and
 * playoff simulation are untouched; the UI now receives the schedule the
 * worker already holds.
 */
// @vitest-environment jsdom
import React from 'react';
import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { serializeLeagueDelta, applyLeagueDelta } from '../../src/worker/serialization.js';
import { resolveUserWeekMatchup } from '../../src/ui/utils/userWeekMatchup.js';
import PostseasonHub from '../../src/ui/components/PostseasonHub.jsx';

const teams = [
  { id: 0, abbr: 'BUF', name: 'Buffalo Bills', conf: 0 },
  { id: 6, abbr: 'PIT', name: 'Pittsburgh Steelers', conf: 0 },
  { id: 20, abbr: 'MIN', name: 'Minnesota Vikings', conf: 1 },
  { id: 26, abbr: 'SEA', name: 'Seattle Seahawks', conf: 1 },
];
const playoffSeeds = {
  0: [{ teamId: 0, seed: 2, conf: 0 }, { teamId: 6, seed: 7, conf: 0 }],
  1: [{ teamId: 20, seed: 3, conf: 1 }, { teamId: 26, seed: 6, conf: 1 }],
};

const week18 = { week: 18, games: [{ home: 0, away: 6, played: true, homeScore: 24, awayScore: 17 }] };
const week19 = { week: 19, games: [
  { home: 0, away: 6, played: false, round: 'wildcard', conf: 0 },
  { home: 20, away: 26, played: false, round: 'wildcard', conf: 1 },
] };

const regularView = { phase: 'regular', week: 18, userTeamId: 0, teams, playoffSeeds: null, schedule: { weeks: [week18] } };
const playoffView = { ...regularView, phase: 'playoffs', week: 19, playoffSeeds, schedule: { weeks: [week18, week19] } };

describe('STATE_UPDATE carries the authoritative schedule', () => {
  it('the week-18 -> week-19 delta includes the new playoff round and the UI merge holds it', () => {
    const { delta } = serializeLeagueDelta(playoffView, regularView);
    expect(delta.schedule).toEqual(playoffView.schedule);
    const merged = applyLeagueDelta(regularView, delta);
    expect(merged.schedule.weeks.map((w) => w.week)).toEqual([18, 19]);
  });

  it('a played result inside an existing week is delivered too', () => {
    const played = { ...playoffView, week: 20, schedule: { weeks: [week18, { ...week19, games: week19.games.map((g) => ({ ...g, played: true, homeScore: 30, awayScore: 20 })) }] } };
    const { delta } = serializeLeagueDelta(played, playoffView);
    expect(applyLeagueDelta(playoffView, delta).schedule.weeks[1].games[0]).toMatchObject({ played: true, homeScore: 30 });
  });

  it('an unchanged schedule is not resent', () => {
    const { delta } = serializeLeagueDelta({ ...playoffView, ownerApproval: 70 }, playoffView);
    expect(Object.prototype.hasOwnProperty.call(delta, 'schedule')).toBe(false);
  });
});

describe('postseason screens after a delta-only playoff advance', () => {
  const merged = applyLeagueDelta(regularView, serializeLeagueDelta(playoffView, regularView).delta);

  it('"Play this week" names the real opponent from the schedule', () => {
    const { userTeam, opponent, isHome } = resolveUserWeekMatchup(merged);
    expect({ user: userTeam?.abbr, opponent: opponent?.abbr, isHome }).toEqual({ user: 'BUF', opponent: 'PIT', isHome: true });
  });

  it('the stale pre-fix schedule produced the "???" opponent', () => {
    const stale = { ...merged, schedule: regularView.schedule };
    expect(resolveUserWeekMatchup(stale).opponent).toBeNull();
  });

  it('League > Postseason lists the round instead of "not generated yet"', () => {
    render(<PostseasonHub league={merged} onOpenBoxScore={() => {}} />);
    expect(screen.queryByText(/Playoff schedule not generated yet/)).toBeNull();
    expect(screen.getAllByText(/PIT/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/SEA/).length).toBeGreaterThan(0);
  });
});

describe('schedule mutated in place after it was sent (the worker appends rounds in place)', () => {
  it('still sends the appended round and in-place results', () => {
    const schedule = { weeks: [{ week: 19, games: [{ home: 0, away: 6, played: false }] }] };
    const sent = { ...playoffView, schedule };
    // First send establishes what the UI holds.
    serializeLeagueDelta(sent, regularView);
    // The worker then writes the result and pushes the next round into the SAME object.
    schedule.weeks[0].games[0] = { ...schedule.weeks[0].games[0], played: true, homeScore: 24, awayScore: 21 };
    schedule.weeks.push({ week: 20, games: [{ home: 0, away: 26, played: false }] });
    const next = { ...sent, week: 20 };
    const { delta } = serializeLeagueDelta(next, sent);
    expect(delta.schedule?.weeks.map((w) => w.week)).toEqual([19, 20]);
    expect(delta.schedule.weeks[0].games[0]).toMatchObject({ played: true, homeScore: 24 });
  });
});
