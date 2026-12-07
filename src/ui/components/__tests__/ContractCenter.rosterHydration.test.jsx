/** @vitest-environment jsdom */
/**
 * Contract Center (in-season mode) builds its retention board with
 * buildRetentionBoard, which reads the team's players from `league.players`.
 * The worker view state never sends `league.players`, so the board, and with
 * it every bucket, was always empty outside the re-signing phase.
 *
 * The board must be hydrated from the team's roster WITHOUT changing whom it
 * selects: buildRetentionBoard's candidates are this team's players whose
 * `(status ?? 'active') === 'active'`, and its "Expiring now" bucket is those
 * with one contract year or less (a missing contract reads as 0 years).
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import ContractCenter from '../ContractCenter.jsx';
import { buildRetentionBoard } from '../../../core/retention/reSigning.js';

afterEach(cleanup);

// facesjs (rendered via FaceAvatar on board rows) touches IntersectionObserver,
// which jsdom does not implement (same stub as playerCardGridIdSafety.test.jsx).
beforeEach(() => {
  global.IntersectionObserver = vi.fn(function () {
    return { observe: vi.fn(), unobserve: vi.fn(), disconnect: vi.fn() };
  });
});

const USER = 4;
const c = (years, baseAnnual = 5) => ({ baseAnnual, signingBonus: 0, yearsTotal: Math.max(years, 1), years, yearsRemaining: years });
const p = (id, name, pos, ovr, extra) => ({ id, name, pos, ovr, potential: ovr, age: 27, morale: 70, schemeFit: 70, ...extra });

function roster() {
  return [
    p('qb', 'Expiring Quarterback', 'QB', 86, { contract: c(1, 24) }),
    p('wr', 'Signed Receiver', 'WR', 80, { contract: c(3, 12) }),
    p('te', 'Tagged Tight End', 'TE', 78, { contract: c(1, 11), extensionDecision: 'tagged' }),
    p('lb', 'Unsigned Linebacker', 'LB', 66, {}),
    p('rb', 'Injured Back', 'RB', 74, { status: 'injured_reserve', contract: c(1, 3) }),
    p('cb', 'Practice Corner', 'CB', 60, { status: 'practice_squad', contract: c(1, 1) }),
    p('s', 'Injured Safety', 'S', 62, { status: 'injured_reserve', contract: c(1, 1) }),
  ];
}

function league(extra = {}) {
  return {
    phase: 'regular', year: 2025, week: 6, userTeamId: USER,
    teams: [
      { id: 1, name: 'Other', abbr: 'OTH', capTotal: 301.2, capUsed: 250, capRoom: 51.2, deadCap: 0, roster: [p('o1', 'Other Player', 'QB', 90, { contract: c(1) })] },
      { id: USER, name: 'User Club', abbr: 'USR', wins: 3, losses: 2, ties: 0, capTotal: 301.2, capUsed: 260, capRoom: 41.2, deadCap: 2, roster: roster() },
    ],
    ...extra,
  };
}

// Board rows render "Name · POS".
const named = (name) => new RegExp(`^${name} · `);
const bucket = (title) => screen.getByText(new RegExp(`^${title} \\(\\d+\\)$`)).closest('section');
const bucketCount = (title) => Number(screen.getByText(new RegExp(`^${title} \\((\\d+)\\)$`)).textContent.match(/\((\d+)\)/)[1]);

describe('Contract Center roster hydration', () => {
  it('builds the retention board from the team roster when league.players is absent', () => {
    const lg = league();
    expect(lg.players).toBeUndefined();
    render(<ContractCenter league={lg} actions={{}} onNavigate={() => {}} />);
    // Active-status players of the user team only; IR / practice squad and other teams are not candidates.
    const expected = buildRetentionBoard(lg.teams[1], { ...lg, players: lg.teams[1].roster.map((pl) => ({ ...pl, teamId: USER })) });
    expect(expected.board.map((r) => r.player.id).sort()).toEqual(['lb', 'qb', 'te', 'wr']);
    expect(bucketCount('Expiring now')).toBe(3);
    const expiringNow = within(bucket('Expiring now'));
    for (const name of ['Expiring Quarterback', 'Tagged Tight End', 'Unsigned Linebacker']) expect(expiringNow.getByText(named(name))).toBeTruthy();
    for (const name of ['Signed Receiver', 'Injured Back', 'Practice Corner', 'Injured Safety', 'Other Player']) expect(expiringNow.queryByText(named(name))).toBeNull();
  });

  it('keeps the board\'s candidate selection: non-active statuses stay off every bucket', () => {
    render(<ContractCenter league={league()} actions={{}} onNavigate={() => {}} />);
    for (const name of ['Injured Back', 'Practice Corner', 'Injured Safety', 'Other Player']) expect(screen.queryByText(named(name))).toBeNull();
  });

  it('uses league.players unchanged when a caller provides it', () => {
    const lg = league({ players: [{ ...p('extra', 'Provided Player', 'DE', 82, { contract: c(1, 9) }), teamId: USER, status: 'active' }] });
    render(<ContractCenter league={lg} actions={{}} onNavigate={() => {}} />);
    expect(bucketCount('Expiring now')).toBe(1);
    expect(within(bucket('Expiring now')).getByText(named('Provided Player'))).toBeTruthy();
    expect(screen.queryByText(named('Expiring Quarterback'))).toBeNull();
  });

  it('shows empty buckets, not an error, for a hydrated empty roster', () => {
    const lg = league();
    lg.teams[1].roster = [];
    render(<ContractCenter league={lg} actions={{}} onNavigate={() => {}} />);
    expect(bucketCount('Expiring now')).toBe(0);
  });
});
